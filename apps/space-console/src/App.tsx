import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isSettingsRouteId,
  type ActivitySummaryI18n,
  type ControlState,
  type HubServerEvent,
  type ManagedDesktopDigestItem,
  type RuntimeBootstrapReadiness,
  type SettingsRouteId,
} from '@hi0/protocol';
import type { WindowEntry, Wland } from 'wland/client';
import {
  ExternalLink,
  Globe,
  Minimize2,
  MoreHorizontal,
  Pin,
  PinOff,
  Plug,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  Button,
  ChromeButton,
  Dialog,
  DialogContent,
  EmptyState,
  OverlayDialog,
  StatusBadge,
  ToggleButton,
  Tooltip,
  VisuallyHidden,
  useLiveAnnouncer,
} from './ui';
import { MacScrollArea } from './components/MacScrollArea';
import { ModalSuspenseFallback } from './components/ModalSuspenseFallback';
import { OverlayDragStrip } from './components/OverlayDragStrip';
import { ShellWindowChrome } from './components/ShellWindowChrome';
import { SurfaceErrorBoundary } from './components/SurfaceErrorBoundary';
import { extractLiveTailLines, StageLiveStreamStrip } from './components/StageLiveStreamStrip';
import { syncHostBrowserViewerFocus } from './components/host-browser-helpers';
import type { LinkedTaskDesktopCardInfo } from './managed-agent/ManagedSessionDetailView';
import { resolveLiveTaskPhaseLabel } from './managed-agent/task-stage-phase';
import { useManagedSessionStreaming } from './managed-agent/useManagedAgent';
import {
  applyServerScheduledTasksSnapshot,
  extractLatestThoughtHeading,
  resetActivitySidebarStoreForTest,
  selectActivityTaskCards,
  setActivitySidebarOpen,
  useActivityScheduledTasks,
  useActivitySidebarOpen,
  type ActivityScheduledTaskItem,
  type ActivityTaskCardItem,
} from './managed-agent/activity-sidebar-store';
import {
  IntelligentUiActionProvider,
  type Hi0UiHostActionHandlers,
} from './managed-agent/intelligent-ui-actions';
import {
  SpiritOrbDock,
  type SpiritOrbDockHandle,
  type SpiritOrbStage,
} from './managed-agent/SpiritOrbDock';
import {
  patchLiveSubtitleStyle,
  setOrbDefaultInteraction,
  setPreferredLiveVoice,
} from './managed-agent/live-subtitle-style';
import {
  writePersistedLiveVoiceModel,
  writePersistedLiveVoiceVolume,
} from './managed-agent/live-voice-preferences';
import {
  dismissSpatialDeliverable,
  dismissSpatialDeliverableByTitle,
  subscribeSpatialDeliverableCancel,
  upsertSpatialDeliverableFromLiveOutput,
} from './managed-agent/spatial-deliverable-store';
import {
  buildAuthenticatedArtifactThumbUrl,
  getArtifactsListSnapshot,
  notifyArtifactsChanged,
  useArtifactsList,
} from './artifacts/artifacts-list-store';
import { useDesktopCustomization } from './managed-agent/useDesktopCustomization';
import {
  getManagedAgentShellSnapshot,
  isManagedProviderConfigured,
  useManagedAgentActions,
  useManagedAgentShell,
  useManagedRunningSessionsLiveProgress,
} from './managed-agent/useManagedAgent';
import type { QuickLookOriginRect } from './components/quick-look-helpers';
import type { ViewportObstacleBox } from './components/spatial-browser-canvas';
import { extOfName, normalizeWorkspaceRel } from './native-apps/activity-helpers';
import { formatActivitySummary, type LocalizableActivitySummary } from './lib/activity-summary';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from './lib/escape-stack';
import { isWindowsDesktopShell } from './lib/host-platform';
import type { HubMutationResult } from './lib/hub-mutation';
import { useDocumentTitle } from './lib/use-document-title';
import type { SpaceUploadBatchResult } from './lib/space-upload';
import {
  computeMaxOutputMtimeMs,
  countUnseenOutputs,
  readOutputsSeenAtMs,
  writeOutputsSeenAtMs,
} from './outputs-seen';
import {
  AppIcon,
  SystemLauncherIcon,
  SystemSettingsIcon,
} from './AppIcon';
import {
  DesktopToastLayer,
  shouldShowFullscreenExitZone,
  type DesktopToastOffset,
} from './agent-island/DesktopToastLayer';
import { countNeedsYouDecisions } from './agent-island/NeedsYouTray';
import type { SpatialTaskWindowData } from './components/SpatialTaskWindowCard';
import type {
  BlockedAgentNotice,
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveActivityHighlight,
  LiveWorkspaceOutput,
} from './types/activity';
import type {
  ContextMenuEntry,
  ContextMenuState,
} from './SystemContextMenu';
import { HostFolderApprovalBanner } from './security/HostFolderApprovalBanner';
import { HandoffBanner } from './security/HandoffBanner';
import {
  ACTIVITY_OUTPUTS_TARGET,
  mapRuntimeIdToNativeApp,
  NativeAppManager,
  type NativeAppId,
  type NativeAppWindowState,
} from './native-apps/NativeAppManager';
import { classifyWorkspaceFile, isImageFile } from './lib/file-types';
import type { OnboardingSetupStep, ThemePreference } from './onboarding/Hi0Onboarding';
import {
  evaluateAbyssBootstrapPoll,
  stripOnboardingQueryParam,
  type VoiceBootstrapPhase,
} from './onboarding/voice-bootstrap-state';
import {
  fetchSpaceWithRetry,
  resolveInitialOnboardingGate,
  runOnboardingProbe,
  type OnboardingGateState,
  type OnboardingStatusProbe,
} from './onboarding/onboarding-gate';
import {
  BUILTIN_AGENT_META,
  isBuiltinClientId,
} from './onboarding/ai-agents';
import { lazyWithReload, requestAppReload, shouldReloadForBuildId } from './lib/lazy-with-reload';
import { ReconnectingWebSocket } from './lib/reconnecting-ws';

import { SettingsModal } from './settings/SettingsModal';
let activitySidebarLoadPromise: Promise<{
  default: typeof import('./managed-agent/ActivitySidebar').ActivitySidebar;
}> | null = null;
const loadActivitySidebarModule = () => {
  if (!activitySidebarLoadPromise) {
    activitySidebarLoadPromise = import('./managed-agent/ActivitySidebar')
      .then((m) => ({ default: m.ActivitySidebar }))
      .catch((err) => {
        activitySidebarLoadPromise = null;
        throw err;
      });
  }
  return activitySidebarLoadPromise;
};
const ActivitySidebar = lazyWithReload(loadActivitySidebarModule);
const ArtifactsLibraryWindow = lazyWithReload(() =>
  import('./artifacts/ArtifactsLibraryWindow').then((m) => ({
    default: m.ArtifactsLibraryWindow,
  })),
);
const Hi0ShellRail = lazyWithReload(() =>
  import('./managed-agent/Hi0ShellRail').then((m) => ({
    default: m.Hi0ShellRail,
  })),
);
const Hi0WorkspaceStrip = lazyWithReload(() =>
  import('./managed-agent/Hi0WorkspaceStrip').then((m) => ({
    default: m.Hi0WorkspaceStrip,
  })),
);
const Hi0TaskStageStatus = lazyWithReload(() =>
  import('./managed-agent/Hi0TaskStageStatus').then((m) => ({
    default: m.Hi0TaskStageStatus,
  })),
);
let rightCompanionDrawerLoadPromise: Promise<{
  default: typeof import('./managed-agent/RightCompanionDrawer').RightCompanionDrawer;
}> | null = null;
const loadRightCompanionDrawerModule = () => {
  if (!rightCompanionDrawerLoadPromise) {
    rightCompanionDrawerLoadPromise = import('./managed-agent/RightCompanionDrawer')
      .then((m) => ({ default: m.RightCompanionDrawer }))
      .catch((err) => {
        rightCompanionDrawerLoadPromise = null;
        throw err;
      });
  }
  return rightCompanionDrawerLoadPromise;
};
const RightCompanionDrawer = lazyWithReload(loadRightCompanionDrawerModule);
let desktopWindowsCardLoadPromise: Promise<{
  default: typeof import('./components/DesktopWindowsCard').DesktopWindowsCard;
}> | null = null;
const loadDesktopWindowsCardModule = () => {
  if (!desktopWindowsCardLoadPromise) {
    desktopWindowsCardLoadPromise = import('./components/DesktopWindowsCard')
      .then((m) => ({ default: m.DesktopWindowsCard }))
      .catch((err) => {
        desktopWindowsCardLoadPromise = null;
        throw err;
      });
  }
  return desktopWindowsCardLoadPromise;
};
const DesktopWindowsCard = lazyWithReload(loadDesktopWindowsCardModule);
const DesktopWidgetLayer = lazyWithReload(() =>
  import('./managed-agent/DesktopWidgetLayer').then((m) => ({ default: m.DesktopWidgetLayer })),
);
const DockOutputsStack = lazyWithReload(() =>
  import('./components/DockOutputsStack').then((m) => ({ default: m.DockOutputsStack })),
);
const SystemContextMenu = lazyWithReload(() =>
  import('./SystemContextMenu').then((m) => ({ default: m.SystemContextMenu })),
);
let agentActivityDrawerLoadPromise: Promise<{
  default: typeof import('./agent-island/AgentActivityDrawer').AgentActivityDrawer;
}> | null = null;
const loadAgentActivityDrawerModule = () => {
  if (!agentActivityDrawerLoadPromise) {
    agentActivityDrawerLoadPromise = import('./agent-island/AgentActivityDrawer')
      .then((m) => ({ default: m.AgentActivityDrawer }))
      .catch((err) => {
        agentActivityDrawerLoadPromise = null;
        throw err;
      });
  }
  return agentActivityDrawerLoadPromise;
};
const AgentActivityDrawer = lazyWithReload(loadAgentActivityDrawerModule);
const Hi0Onboarding = lazyWithReload(() =>
  Promise.all([
    import('./onboarding/Hi0Onboarding'),
    loadI18nNamespace('settings'),
  ]).then(([m]) => ({ default: m.Hi0Onboarding })),
);
const SpaceQuickLookOverlay = lazyWithReload(() =>
  import('./components/SpaceQuickLookOverlay').then((m) => ({ default: m.SpaceQuickLookOverlay })),
);
const ArtifactWorkbenchOverlay = lazyWithReload(() =>
  import('./artifacts/ArtifactWorkbenchOverlay').then((m) => ({
    default: m.ArtifactWorkbenchOverlay,
  })),
);
import type { Hi0UpdateInfo } from './lib/use-in-app-updater';
import {
  openInFinder,
  selectSpaceDir,
  type PendingHostFolderLinkRequest,
  type SpaceStatusResponse,
} from './settings/space-types';
import {
  computeDockApps,
  filterLauncherApps,
  findMatchingWindows,
  formatAppTitle,
  isDesktopGuiApp,
  isPinnedDockApp,
  type GuestAppInfo,
} from './app-catalog';
import { applyHostSuggestedLocale, formatTime, loadI18nNamespace, setLocale, t as i18nT, useI18n } from './i18n';
import { useActionFeedback, type DesktopToastInput } from './lib/action-feedback';
import { formatUserError } from './lib/error-format';
import {
  appendViewerTokenToUrl,
  hubFetch,
  onMcpViewerTokenChange,
  requestMcpViewerTokenRefresh,
  updateMcpViewerToken,
} from './lib/hub-auth';
import {
  appendActivityChunk,
  applyActivityDone,
  applyActivitySnapshot,
  applyActivityStart,
  getActivityEntriesSnapshot,
  useActivityEntries,
  useActivitySummaryMeta,
  useLiveHierarchies,
} from './stores/activity-store';
import {
  allowBlockedDomain,
  decideApprovalWithResult,
  dismissBlockedDomain,
  useApprovalsPollingLifecycle,
  useApprovalsStore,
} from './stores/approvals-store';
import {
  applyHubReadinessPatch,
  getHubStatusSnapshot,
  isWaylandSystemWaking,
  refreshHubStatus,
  setHubApps,
  setHubBootstrapIssue,
  setHubControlPatch,
  setHubWorkspaceDir,
  useHubStatusAppSlice,
  useHubStatusPollingLifecycle,
} from './stores/hub-status-store';
import { refreshMcpClients, useMcpClientsLease } from './stores/mcp-clients-store';
import {
  WlandStage,
  type ActiveBrowserCanvasSummary,
  type RuntimeAppId,
} from './WlandStage';
import {
  resolveWallpaperAmbientAccent,
  selectWallpaper,
  syncCustomWallpaper,
  syncServerWallpaperState,
  syncWallpaperTheme,
  useWallpaper,
} from './wallpapers';
import { WallpaperCredit, WallpaperLayer } from './components/WallpaperLayer';

interface WallpaperResponse {
  ok: boolean;
  hasCustom: boolean;
  url: string | null;
  state?: unknown;
  theme?: 'light' | 'dark' | null;
  themePreference?: ThemePreference | null;
}

function shallowEqualWindows(a: readonly WindowEntry[], b: readonly WindowEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.key !== y.key ||
      x.appId !== y.appId ||
      x.title !== y.title ||
      x.focused !== y.focused ||
      x.minimized !== y.minimized ||
      x.maximized !== y.maximized ||
      x.fullscreen !== y.fullscreen
    ) {
      return false;
    }
  }
  return true;
}

function detectImageMime(file: File): string {
  const lowerName = file.name.toLowerCase();
  if (file.type && file.type !== 'application/octet-stream') return file.type;
  if (lowerName.endsWith('.heic') || lowerName.endsWith('.heif')) return 'image/heic';
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

export function App() {
  const { t, locale } = useI18n();

  const mcpEmbedMode = useMemo(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('mcp') === '1';
    } catch {
      return false;
    }
  }, []);
  const consoleClientId = mcpEmbedMode ? 'mcp-console' : 'local-console';

  const [themePreference, setThemePreference] = useState<ThemePreference>(() => {
    try {
      const saved = localStorage.getItem('hi0.theme');
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // Ignore storage errors
    }
    return 'system';
  });

  const [systemDark, setSystemDark] = useState<boolean>(() =>
    window.matchMedia('(prefers-color-scheme: dark)').matches,
  );

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const theme: 'light' | 'dark' =
    themePreference === 'system' ? (systemDark ? 'dark' : 'light') : themePreference;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.hi0Theme = theme;
    document.documentElement.style.colorScheme = theme;
    window.hi0Native?.setTheme?.(themePreference);
    if (!mcpEmbedMode) {
      try {
        localStorage.setItem('hi0.theme', themePreference);
      } catch {
        // Ignore
      }
    }
  }, [theme, themePreference, mcpEmbedMode]);

  const remoteThemeSyncRef = useRef(false);

  const handleUserThemePreferenceChange = useCallback(
    (next: ThemePreference) => {
      remoteThemeSyncRef.current = false;
      setThemePreference(next);
    },
    [],
  );

  useEffect(() => {
    if (!mcpEmbedMode) return;
    try {
      const params = new URLSearchParams(window.location.search);
      const queryLocale = params.get('locale');
      if (queryLocale) {
        applyHostSuggestedLocale(queryLocale);
      }
      if (params.has('token')) {
        params.delete('token');
        const nextSearch = params.toString();
        window.history.replaceState(
          null,
          '',
          `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`,
        );
      }
    } catch {
      // Ignore invalid query string
    }
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'hi0-mcp-console-ready' }, '*');
      }
    } catch {
      // Ignore cross-origin postMessage failures
    }
    const onHostMessage = (ev: MessageEvent) => {
      if (ev.source !== window.parent) return;
      const msg = ev.data as { type?: unknown; locale?: unknown; viewerToken?: unknown } | null;
      if (!msg || typeof msg !== 'object' || msg.type !== 'hi0-mcp-host-context') return;
      if (typeof msg.locale === 'string' && msg.locale.trim()) {
        applyHostSuggestedLocale(msg.locale.trim());
      }
      if (typeof msg.viewerToken === 'string' && msg.viewerToken.trim()) {
        updateMcpViewerToken(msg.viewerToken.trim());
      }
    };
    window.addEventListener('message', onHostMessage);
    return () => window.removeEventListener('message', onHostMessage);
  }, [mcpEmbedMode]);

  useEffect(() => {
    const shell = window.hi0Native;
    if (!shell) return;
    if (shell.platform === 'windows') {
      document.documentElement.dataset.hi0Shell = 'windows';
    } else if (shell.isDesktopShell && !document.documentElement.dataset.hi0Shell) {
      document.documentElement.dataset.hi0Shell = 'macos';
    }
  }, []);

  const windowsShell = isWindowsDesktopShell();

  const embedMode = useMemo(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('embed') === '1';
    } catch {
      return false;
    }
  }, []);
  const [updateInfo, setUpdateInfo] = useState<Hi0UpdateInfo | null>(null);
  const updateCheckedOnBootRef = useRef(false);
  const hasUpdateAvailable = Boolean(
    updateInfo?.ok && updateInfo.updateAvailable && updateInfo.latestVersion,
  );

  const [onboardingGate, setOnboardingGate] = useState<OnboardingGateState>(() => {
    try {
      return resolveInitialOnboardingGate({
        search: window.location.search,
        doneFlag: localStorage.getItem('hi0.onboarding.v1.done'),
      });
    } catch {
      return 'done';
    }
  });
  const setOsOnboardingOpen = useCallback((open: boolean) => {
    setOnboardingGate(open ? 'open' : 'done');
  }, []);
  const osOnboardingOpen = onboardingGate === 'open';
  const onboardingChecking = onboardingGate === 'checking';
  const [onboardingStepReq, setOnboardingStepReq] = useState<{
    step: OnboardingSetupStep;
    seq: number;
    reconfigure: boolean;
  }>({ step: 'login', seq: 0, reconfigure: false });

  // Single-orb first-boot voice awakening state (Zero Duplicate Orb / Zero Duplicate Voice Hook)
  const [voiceBootstrapPhase, setVoiceBootstrapPhase] = useState<VoiceBootstrapPhase>('inactive');
  const [liveVoiceActive, setLiveVoiceActive] = useState(false);
  const [voiceBootstrapRuntime, setVoiceBootstrapRuntime] = useState<{
    ready: boolean;
    percent: number;
  }>({ ready: false, percent: 0 });
  const spiritOrbDockRef = useRef<SpiritOrbDockHandle | null>(null);
  const silentBackgroundMissionRef = useRef<boolean>(false);
  const onboardingWakeExitTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (onboardingWakeExitTimerRef.current !== null) {
        window.clearTimeout(onboardingWakeExitTimerRef.current);
      }
    },
    [],
  );

  const openOnboardingSetup = useCallback(
    (step: OnboardingSetupStep = 'login') => {
      setSettingsOpen(false);
      setActivityDrawerOpen(false);
      setLauncherOpen(false);
      setOnboardingStepReq((prev) => ({
        step,
        seq: prev.seq + 1,
        reconfigure: true,
      }));
      setOsOnboardingOpen(true);
    },
    [setOsOnboardingOpen],
  );

  // Resolve port-independent onboarding completion against unauthenticated Hub `/api/status`
  // before ever rendering first-run onboarding, so upgrades across Hub ports (e.g. 17700 -> 1108)
  // or fresh browser visits never flash or trap already-configured users in onboarding, while
  // waiting through slow cold-boot WSL2 diagnostics without prematurely falling back to `done`.
  useEffect(() => {
    if (embedMode || onboardingGate !== 'checking') return;
    let cancelled = false;
    let retryTimer: number | null = null;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          resolve();
        }, ms);
      });

    void runOnboardingProbe({
      fetchStatus: async () => {
        const res = await hubFetch('/api/status');
        return res.ok ? ((await res.json()) as OnboardingStatusProbe) : null;
      },
      sleep,
      isCancelled: () => cancelled,
    }).then((decision) => {
      if (cancelled || decision === 'cancelled') return;
      if (decision === 'skip') {
        try {
          localStorage.setItem('hi0.onboarding.v1.done', 'true');
        } catch {
          // Ignore storage errors
        }
        setOnboardingGate('done');
      } else {
        setOnboardingGate('open');
      }
    });

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [embedMode, onboardingGate]);

  const [customWallpaperUrl, setCustomWallpaperUrl] = useState<string | null>(null);
  const [uploadingWallpaper, setUploadingWallpaper] = useState(false);

  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();
  const statusReady = hubStatus.loaded;
  const controlState = hubStatus.controlState;
  const controlLocked = hubStatus.controlLocked;
  const waitingExternalTakeover = hubStatus.waitingExternalTakeover;
  const externalTakeoverDeadlineAt = hubStatus.externalTakeoverDeadlineAt;
  const waylandReady = hubStatus.waylandReady;
  const vmRunning = hubStatus.vmRunning;
  const bootstrapIssue = hubStatus.bootstrapIssue;
  const workspaceDir = hubStatus.workspaceDir;
  const apps = hubStatus.apps;
  const needsOnboardingReset = hubStatus.needsOnboardingReset;
  const recentLaunchIssues = hubStatus.recentLaunchIssues;
  const egressMode = hubStatus.egressMode;

  useApprovalsPollingLifecycle({
    enabled: !embedMode,
    pollEgress: !embedMode && egressMode !== 'all',
    pollApprovals: !embedMode,
  });
  const approvalsState = useApprovalsStore();

  const [hubOffline, setHubOffline] = useState(false);
  const [controlWsOpen, setControlWsOpen] = useState(false);
  const [retryingOffline, setRetryingOffline] = useState(false);
  const hubOfflineRef = useRef(false);
  const latestBootstrapReadinessRef = useRef<RuntimeBootstrapReadiness | null>(null);
  const abyssBootstrapPushHandlerRef = useRef<((bootstrap: RuntimeBootstrapReadiness) => void) | null>(null);
  const lastHumanInputAtRef = useRef<number>(Date.now());
  const [retryingBootstrap, setRetryingBootstrap] = useState(false);

  // Silently check for app updates on boot and surface a macOS-style red badge on Settings (never auto-popup).
  useEffect(() => {
    if (embedMode || osOnboardingOpen || updateCheckedOnBootRef.current) {
      return;
    }
    updateCheckedOnBootRef.current = true;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void hubFetch('/api/system/update-check')
        .then((res) => (res.ok ? res.json() : null))
        .then((data: Hi0UpdateInfo | null) => {
          if (cancelled || !data?.ok) return;
          setUpdateInfo(data);
        })
        .catch(() => {
          // Ignore offline errors silently
        });
    }, 3000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [embedMode, osOnboardingOpen]);

  useEffect(() => {
    if (mcpEmbedMode) return;
    if (remoteThemeSyncRef.current) {
      remoteThemeSyncRef.current = false;
      return;
    }
    void hubFetch('/api/system/theme', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme, preference: themePreference }),
    }).catch(() => null);
  }, [theme, themePreference, vmRunning, waylandReady, mcpEmbedMode]);

  // Unified desktop window z-index allocator shared by Wayland windows, Chromium, and First-Party Native Apps.
  // Normal windows sit in 100..3099 (below Pinned 3200..3799, Dock 4000, Dynamic Island 4250).
  const windowZRef = useRef(100);
  const allocateWindowZ = useCallback(() => {
    windowZRef.current = windowZRef.current >= 3090 ? 101 : windowZRef.current + 1;
    return windowZRef.current;
  }, []);
  const getTopWindowZ = useCallback(() => windowZRef.current, []);

  // First-Party Native System Apps state (Unified Full-Screen Task History Panel)
  const [focusedNativeApp, setFocusedNativeApp] = useState<NativeAppId | null>(null);
  const [nativeApps, setNativeApps] = useState<Record<NativeAppId, NativeAppWindowState>>({
    activity: { id: 'activity', open: false, minimized: false, zIndex: 100 },
  });

  const [orbObstacleRect, setOrbObstacleRect] = useState<ViewportObstacleBox | null>(null);
  const [hoveredStageUrl, setHoveredStageUrl] = useState<string | null>(null);
  const handleOrbObstacleRectChange = useCallback((next: ViewportObstacleBox | null) => {
    setOrbObstacleRect((prev) => {
      if (!prev && !next) return prev;
      if (
        prev &&
        next &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.right === next.right &&
        prev.bottom === next.bottom
      ) {
        return prev;
      }
      return next;
    });
  }, []);
  const [quickLookPath, setQuickLookPath] = useState<string | null>(null);
  const [quickLookMounted, setQuickLookMounted] = useState(false);
  const [quickLookSiblings, setQuickLookSiblings] = useState<LiveWorkspaceOutput[] | null>(null);
  const [quickLookOriginRect, setQuickLookOriginRect] = useState<QuickLookOriginRect | null>(null);
  const quickLookAutoOpenedRef = useRef(false);

  useEffect(() => {
    if (quickLookPath) setQuickLookMounted(true);
  }, [quickLookPath]);

  const artifactsList = useArtifactsList();
  const [activeArtifactWorkbench, setActiveArtifactWorkbench] = useState<{
    artifactId: string;
    title?: string;
    previewUrl?: string | null;
  } | null>(null);

  const openArtifactWorkbench = useCallback(
    (artifactId: string, meta?: { title?: string; previewUrl?: string | null }) => {
      const cleanId = artifactId.trim();
      if (!cleanId) return;
      wlandRef.current?.input.blur();
      setLauncherOpen(false);
      setSearchQuery('');
      setQuickLookPath(null);
      setActivitySidebarOpen(false);
      setNativeApps((prev) =>
        prev.activity.open
          ? { ...prev, activity: { ...prev.activity, open: false, minimized: false } }
          : prev,
      );
      const cached = getArtifactsListSnapshot().find((a) => a.id === cleanId);
      setActiveArtifactWorkbench({
        artifactId: cleanId,
        title: cached?.title ?? meta?.title,
        previewUrl: cached?.previewUrl ?? meta?.previewUrl ?? null,
      });
    },
    [],
  );

  const openQuickLook = useCallback(
    (
      targetPath?: string | null,
      previewSiblings?: LiveWorkspaceOutput[],
      originRect?: QuickLookOriginRect | null,
    ) => {
      wlandRef.current?.input.blur();
      const cleanTarget = targetPath ? normalizeWorkspaceRel(targetPath) : '';
      if (cleanTarget.startsWith('artifact:')) {
        const artId = cleanTarget.slice('artifact:'.length).trim();
        if (artId) {
          openArtifactWorkbench(artId);
          return;
        }
      }
      if (cleanTarget) {
        quickLookAutoOpenedRef.current = false;
        setQuickLookSiblings(previewSiblings ?? null);
        setQuickLookOriginRect(originRect ?? null);
        setQuickLookPath(cleanTarget);
        return;
      }
      const fallbackOutput = recentOutputsRef.current.find((o) => !o.isDirectory);
      if (fallbackOutput) {
        quickLookAutoOpenedRef.current = false;
        setQuickLookSiblings(previewSiblings ?? null);
        setQuickLookOriginRect(originRect ?? null);
        setQuickLookPath(normalizeWorkspaceRel(fallbackOutput.path));
      }
    },
    [openArtifactWorkbench],
  );

  const openNativeApp = useCallback(
    (id: NativeAppId, targetPath: string | null = null) => {
      wlandRef.current?.input.blur();
      const z = allocateWindowZ();
      setFocusedNativeApp(id);
      setNativeApps((prev) => ({
        ...prev,
        [id]: {
          ...prev[id],
          open: true,
          minimized: false,
          zIndex: z,
          targetPath,
        },
      }));
    },
    [allocateWindowZ],
  );

  const focusNativeApp = useCallback(
    (id: NativeAppId) => {
      wlandRef.current?.input.blur();
      setFocusedNativeApp(id);
      setNativeApps((prev) => {
        const cur = prev[id];
        if (!cur) return prev;
        if (!cur.minimized && cur.zIndex === windowZRef.current) {
          return prev;
        }
        const z = allocateWindowZ();
        return {
          ...prev,
          [id]: { ...cur, minimized: false, zIndex: z },
        };
      });
    },
    [allocateWindowZ],
  );

  const minimizeNativeApp = useCallback((id: NativeAppId) => {
    setNativeApps((prev) => ({
      ...prev,
      [id]: { ...prev[id], minimized: true },
    }));
    setFocusedNativeApp((curr) => (curr === id ? null : curr));
  }, []);

  const closeNativeApp = useCallback((id: NativeAppId) => {
    setNativeApps((prev) => ({
      ...prev,
      [id]: { ...prev[id], open: false, minimized: false, targetPath: null },
    }));
    setFocusedNativeApp((curr) => (curr === id ? null : curr));
  }, []);

  const [windows, setWindows] = useState<WindowEntry[]>([]);
  const [agentActivity, setAgentActivity] = useState<LocalizableActivitySummary | null>(null);
  const {
    runningActivityEntry,
    latestActivityEntry,
    hasEntries: hasActivityEntries,
  } = useActivitySummaryMeta();
  const activityEntries = useActivityEntries();
  const liveHierarchies = useLiveHierarchies();
  const [recentOutputs, setRecentOutputs] = useState<LiveWorkspaceOutput[]>([]);
  const [outputsSeenAtMs, setOutputsSeenAtMs] = useState<number | null>(() => readOutputsSeenAtMs());
  const recentOutputsRef = useRef<LiveWorkspaceOutput[]>([]);
  recentOutputsRef.current = recentOutputs;
  const markOutputsSeen = useCallback((list?: readonly LiveWorkspaceOutput[]) => {
    const target = list ?? recentOutputsRef.current;
    const next = Math.max(Date.now(), computeMaxOutputMtimeMs(target));
    setOutputsSeenAtMs((prev) => {
      const resolved = prev !== null && prev >= next ? prev : next;
      writeOutputsSeenAtMs(resolved);
      return resolved;
    });
  }, []);
  const unseenOutputsCount = useMemo(
    () => countUnseenOutputs(recentOutputs, outputsSeenAtMs),
    [recentOutputs, outputsSeenAtMs],
  );
  const [recentMcpClients, setRecentMcpClients] = useState<Array<{ name: string; lastSeenAt: number }>>([]);
  const [blockedNotice, setBlockedNotice] = useState<BlockedAgentNotice | null>(null);
  const [activityDrawerOpen, setActivityDrawerOpen] = useState(false);
  const [drawerRequestedTab, setDrawerRequestedTab] = useState<{
    tab: 'stream' | 'connect';
    seq: number;
  } | null>(null);
  const openDynamicIslandConnect = useCallback(() => {
    setLauncherOpen(false);
    setDrawerRequestedTab((prev) => ({ tab: 'connect', seq: (prev?.seq ?? 0) + 1 }));
    setActivityDrawerOpen(true);
  }, []);
  const [actionHighlight, setActionHighlight] = useState<LiveActivityHighlight | null>(null);
  const [highlightsByDesktop, setHighlightsByDesktop] = useState<
    Record<string, LiveActivityHighlight>
  >({});
  const highlightTimersByKeyRef = useRef<Map<string, number>>(new Map());
  const highlightTimerRef = useRef<number | null>(null);

  const [activeDesktopId, setActiveDesktopId] = useState<'home' | string>('home');
  const [desktopViewMode, setDesktopViewMode] = useState<'artifact' | 'stage'>('artifact');
  const [artifactsLibraryOpen, setArtifactsLibraryOpen] = useState(false);
  const [companionDrawerOpen, setCompanionDrawerOpen] = useState(false);
  const [imFocusInputSeq, setImFocusInputSeq] = useState(0);
  const [imPrefillDraft, setImPrefillDraft] = useState<{ text: string; seq: number } | null>(null);
  const autoOpenedArtifactVersionKeysRef = useRef<Set<string>>(new Set());
  const prevActiveTaskStatusRef = useRef<{ id: string | null; status: string | null }>({
    id: null,
    status: null,
  });

  const openTextVenue = useCallback((prefill?: string) => {
    setCompanionDrawerOpen(true);
    setImFocusInputSeq((n) => n + 1);
    if (prefill !== undefined) {
      setImPrefillDraft((prev) => ({ text: prefill, seq: (prev?.seq ?? 0) + 1 }));
    }
  }, []);

  const resolveHighlightDesktopKey = useCallback((hl: LiveActivityHighlight): string => {
    if (hl.sessionId && hl.sessionId.trim()) return hl.sessionId.trim();
    if (hl.client && hl.client.trim() && hl.client !== 'hi0-builtin') {
      return `ext:${hl.client.trim()}`;
    }
    return '__shared__';
  }, []);

  const recordScopedHighlight = useCallback(
    (incoming: LiveActivityHighlight) => {
      const key = resolveHighlightDesktopKey(incoming);
      setActionHighlight((prev) =>
        prev?.actionId && prev.actionId === incoming.actionId ? { ...prev, ...incoming } : incoming,
      );
      setHighlightsByDesktop((prev) => {
        const cur = prev[key];
        const merged =
          cur?.actionId && cur.actionId === incoming.actionId ? { ...cur, ...incoming } : incoming;
        return { ...prev, [key]: merged };
      });
      const prevKeyTimer = highlightTimersByKeyRef.current.get(key);
      if (prevKeyTimer !== undefined) {
        window.clearTimeout(prevKeyTimer);
      }
      const holdMs = Math.max(1800, (incoming.durationMs ?? 0) + 1200);
      const timerId = window.setTimeout(() => {
        highlightTimersByKeyRef.current.delete(key);
        setHighlightsByDesktop((prev) => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }, holdMs);
      highlightTimersByKeyRef.current.set(key, timerId);

      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        setActionHighlight(null);
        highlightTimerRef.current = null;
      }, holdMs);
    },
    [resolveHighlightDesktopKey],
  );
  const [takeoverReason, setTakeoverReason] = useState<string | null>(null);
  const [pendingFolderLinks, setPendingFolderLinks] = useState<PendingHostFolderLinkRequest[]>([]);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [uninstallingAppId, setUninstallingAppId] = useState<string | null>(null);
  const [confirmUninstallApp, setConfirmUninstallApp] = useState<GuestAppInfo | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [pinnedDockIds, setPinnedDockIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('hi0.dock.pinned');
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  });
  const [dockPeek, setDockPeek] = useState(false);
  const [fsBarPeek, setFsBarPeek] = useState(false);
  const dockNavRef = useRef<HTMLElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsRequestedRoute, setSettingsRequestedRoute] = useState<{
    route: SettingsRouteId;
    seq: number;
  } | null>(null);
  const openSettingsAt = useCallback((route: SettingsRouteId) => {
    setSettingsRequestedRoute((prev) => ({ route, seq: (prev?.seq ?? 0) + 1 }));
    setSettingsOpen(true);
  }, []);
  const {
    toasts,
    pushToast: pushFeedbackToast,
    dismissToast,
    notifyWarning,
  } = useActionFeedback();
  const setupModalOpenRef = useRef(false);
  const pendingSetupToastsRef = useRef<
    Array<{ toast: DesktopToastInput; durationMs: number }>
  >([]);
  const seenLaunchIssuesRef = useRef<Set<string>>(new Set());

  const pushDesktopToast = useCallback(
    (toast: DesktopToastInput, durationMs = 5500) => {
      if (setupModalOpenRef.current) {
        pendingSetupToastsRef.current = [
          ...pendingSetupToastsRef.current.slice(-2),
          { toast, durationMs },
        ];
        return;
      }
      pushFeedbackToast(toast, durationMs);
    },
    [pushFeedbackToast],
  );

  const handleSpaceFilesUploaded = useCallback(
    (result: SpaceUploadBatchResult) => {
      const { uploaded, failed } = result;
      if (uploaded.length === 0 && failed.length === 0) return;
      const toastId = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      if (failed.length === 0) {
        const title =
          uploaded.length === 1
            ? t('outputs.upload.toastSavedTitle')
            : t('outputs.upload.toastSavedManyTitle', { count: uploaded.length });
        const body =
          uploaded.length <= 3
            ? uploaded.map((f) => f.path).join(', ')
            : `${uploaded.slice(0, 2).map((f) => f.path).join(', ')} (+${uploaded.length - 2})`;
        pushDesktopToast({
          id: toastId,
          title,
          body,
          tone: 'success',
          createdAt: new Date().toISOString(),
        });
        return;
      }

      if (uploaded.length === 0) {
        const first = failed[0];
        const body =
          failed.length === 1 && first
            ? `${first.filename}: ${first.error}`
            : failed
                .slice(0, 2)
                .map((f) => `${f.filename}: ${f.error}`)
                .join(' · ');
        pushDesktopToast(
          {
            id: toastId,
            title: t('outputs.upload.toastFailedTitle'),
            body,
            tone: 'warning',
            createdAt: new Date().toISOString(),
          },
          7500,
        );
        return;
      }

      const firstErr = failed[0];
      pushDesktopToast(
        {
          id: toastId,
          title: t('outputs.upload.toastPartialTitle', {
            uploaded: uploaded.length,
            total: uploaded.length + failed.length,
          }),
          body: firstErr
            ? `${uploaded[0]?.path ?? ''} · ${firstErr.filename}: ${firstErr.error}`
            : uploaded.map((f) => f.path).join(', '),
          tone: 'warning',
          createdAt: new Date().toISOString(),
        },
        7500,
      );
    },
    [pushDesktopToast, t],
  );
  const [launchingIds, setLaunchingIds] = useState<ReadonlySet<string>>(() => new Set());
  const launchTimersRef = useRef<Map<string, number>>(new Map());
  const prevWindowCountRef = useRef(0);
  const closeRefreshTimerRef = useRef<number | null>(null);

  const clearLaunching = useCallback((appId: string) => {
    const t = launchTimersRef.current.get(appId);
    if (t !== undefined) {
      window.clearTimeout(t);
      launchTimersRef.current.delete(appId);
    }
    setLaunchingIds((prev) => {
      if (!prev.has(appId)) return prev;
      const next = new Set(prev);
      next.delete(appId);
      return next;
    });
  }, []);

  const markLaunching = useCallback(
    (appId: string) => {
      const prevTimer = launchTimersRef.current.get(appId);
      if (prevTimer !== undefined) window.clearTimeout(prevTimer);
      setLaunchingIds((prev) => {
        if (prev.has(appId)) return prev;
        const next = new Set(prev);
        next.add(appId);
        return next;
      });
      const timer = window.setTimeout(() => {
        launchTimersRef.current.delete(appId);
        setLaunchingIds((prev) => {
          if (!prev.has(appId)) return prev;
          const next = new Set(prev);
          next.delete(appId);
          return next;
        });
      }, 5000);
      launchTimersRef.current.set(appId, timer);
    },
    [],
  );

  useEffect(() => {
    if (launchingIds.size === 0) return;
    for (const appId of launchingIds) {
      const entry = apps.find((a) => a.id === appId);
      if (findMatchingWindows(windows, entry ?? appId).length > 0) {
        clearLaunching(appId);
      }
    }
  }, [apps, clearLaunching, launchingIds, windows]);

  useEffect(
    () => () => {
      for (const t of launchTimersRef.current.values()) window.clearTimeout(t);
      launchTimersRef.current.clear();
      if (closeRefreshTimerRef.current !== null) window.clearTimeout(closeRefreshTimerRef.current);
    },
    [],
  );
  const [resetting, setResetting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [onboardingDefaultDir, setOnboardingDefaultDir] = useState<string | null>(null);
  const [desktopRevealing, setDesktopRevealing] = useState(false);
  const autoConnectPromptedRef = useRef(false);

  // Unified shared /api/mcp/clients poller (paused when hidden or embedded)
  const mcpClientsSnap = useMcpClientsLease(!embedMode);
  const hostMcpClients = mcpClientsSnap.clients;
  const customAgentUsers = mcpClientsSnap.customUsers;
  const mcpClientsLoaded = mcpClientsSnap.loaded;

  // Built-in Managed Agent shell slice (excludes high-frequency streaming/sidecar slices) + stable actions
  const managedAgent = useManagedAgentShell(!embedMode);
  const managedActions = useManagedAgentActions();
  const desktopCustom = useDesktopCustomization(!embedMode);
  const [autoStartVoiceSeq, setAutoStartVoiceSeq] = useState(0);
  const [browserCanvasSummary, setBrowserCanvasSummary] = useState<ActiveBrowserCanvasSummary>({
    tabCount: 0,
    minimized: false,
    stageVisible: false,
    overviewActive: false,
    titles: [],
    restoreCanvas: () => {},
    waylandWindowCount: 0,
    waylandTitles: [],
    switchToWaylandDesktop: () => {},
    stageItems: [],
    parkToDesktop: () => {},
    restoreStageItem: () => {},
    closeStageItem: () => {},
  });
  const [orbRequestedStage, setOrbRequestedStage] = useState<{
    stage: SpiritOrbStage;
    seq: number;
    prefillDraft?: string;
  } | null>(null);
  const [onboardingHeroSlot, setOnboardingHeroSlot] = useState<{
    centerX: number;
    centerY: number;
  } | null>(null);
  const [islandNeedsYouCount, setIslandNeedsYouCount] = useState<number | null>(null);
  const requestOrbStage = useCallback((stage: SpiritOrbStage, prefillDraft?: string) => {
    setOrbRequestedStage((prev) => ({
      stage,
      seq: (prev?.seq ?? 0) + 1,
      ...(prefillDraft !== undefined ? { prefillDraft } : {}),
    }));
  }, []);
  const activitySidebarOpen = useActivitySidebarOpen();
  const scheduledTasks = useActivityScheduledTasks();
  const [activityRequestedFocus, setActivityRequestedFocus] = useState<{
    taskKey?: string | null;
    seq: number;
  } | null>(null);
  const requestOpenActivitySidebar = useCallback((taskKey?: string | null) => {
    wlandRef.current?.input.blur();
    setActivityDrawerOpen(false);
    setLauncherOpen(false);
    setActivityRequestedFocus((prev) => ({
      taskKey: taskKey ?? null,
      seq: (prev?.seq ?? 0) + 1,
    }));
    setActivitySidebarOpen(true);
  }, []);

  useEffect(() => {
    if (activitySidebarOpen) {
      wlandRef.current?.input.blur();
    }
  }, [activitySidebarOpen]);

  useEffect(() => {
    if (!managedAgent.loaded) return;
    applyServerScheduledTasksSnapshot(managedAgent.schedules);
  }, [managedAgent.loaded, managedAgent.schedules]);

  useEffect(() => {
    void loadI18nNamespace('settings');
    const timer = window.setTimeout(() => {
      void loadActivitySidebarModule();
      void loadAgentActivityDrawerModule();
      void loadDesktopWindowsCardModule();
    }, 80);
    return () => window.clearTimeout(timer);
  }, []);
  const connectedAgentCount = mcpClientsSnap.connectedCount + (managedAgent.configured ? 1 : 0);
  const agentStatusLoaded = mcpClientsLoaded && managedAgent.loaded;

  const wlandRef = useRef<Wland | null>(null);
  const hostBrowserOpenRef = useRef<((url?: string) => Promise<boolean>) | null>(null);
  const wsRef = useRef<ReconnectingWebSocket | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const handoffAutoRaisedRef = useRef(false);

  // Sync onboarding reset & launch compatibility notifications from shared hub-status store
  useEffect(() => {
    if (needsOnboardingReset && !embedMode && !settingsOpenRef.current) {
      resetActivitySidebarStoreForTest();
      try {
        localStorage.removeItem('hi0.onboarding.v1.done');
        sessionStorage.removeItem('hi0.stage.sessionId');
        sessionStorage.removeItem('hi0.browser.minimized');
      } catch {
        // Ignore storage errors
      }
      setOnboardingStepReq((prev) => ({
        step: 'login',
        seq: prev.seq + 1,
        reconfigure: false,
      }));
      setOsOnboardingOpen(true);
    }
  }, [needsOnboardingReset, embedMode]);

  useEffect(() => {
    for (const issue of recentLaunchIssues) {
      if (issue.code !== 'WAYLAND_INCOMPATIBLE') continue;
      const dedupeKey = `${issue.app}:${issue.detectedAt ?? ''}`;
      if (seenLaunchIssuesRef.current.has(dedupeKey)) continue;
      seenLaunchIssuesRef.current.add(dedupeKey);
      const label = issue.title || issue.app;
      pushDesktopToast(
        {
          id: `wayland-incompat-${issue.app}-${issue.detectedAt ?? Date.now()}`,
          title: t('desktop.launch.waylandIncompatibleTitle', { label }),
          body: t('desktop.launch.waylandIncompatibleReason'),
          tone: 'warning',
          createdAt: new Date().toISOString(),
        },
        11000,
      );
    }
  }, [recentLaunchIssues, pushDesktopToast, t]);

  const refreshStatus = useCallback(async () => {
    await refreshHubStatus();
  }, []);

  const refreshWallpaper = useCallback(async () => {
    try {
      const res = await hubFetch('/api/wallpaper');
      if (!res.ok) return;
      const data = (await res.json()) as WallpaperResponse;
      if (!data.ok) return;
      if (mcpEmbedMode && (data.theme === 'light' || data.theme === 'dark')) {
        remoteThemeSyncRef.current = true;
        setThemePreference(data.theme);
        syncWallpaperTheme(data.theme);
      }
      const resolvedUrl = data.url ? appendViewerTokenToUrl(data.url) : data.url;
      setCustomWallpaperUrl(resolvedUrl);
      syncCustomWallpaper(data.hasCustom ? resolvedUrl : null);
      syncServerWallpaperState(data.state ?? null, { resetIfEmpty: mcpEmbedMode });
    } catch {
      // Ignore
    }
  }, [mcpEmbedMode]);

  useEffect(() => {
    void refreshWallpaper();
  }, [refreshWallpaper]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await hubFetch('/api/system/preferences');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          ok?: boolean;
          preferences?: {
            liveVoice?: {
              voice?: string;
              model?: string;
              orbDefaultInteraction?: string;
              subtitles?: Record<string, unknown>;
            };
          };
        };
        if (cancelled || !data.ok || !data.preferences?.liveVoice) return;
        const lv = data.preferences.liveVoice;
        if (typeof lv.voice === 'string' && lv.voice.trim()) {
          setPreferredLiveVoice(lv.voice.trim());
        }
        if (lv.model === 'gemini-live-duplex-1' || lv.model === 'gemini-live-1') {
          writePersistedLiveVoiceModel(lv.model);
        }
        if (lv.orbDefaultInteraction === 'voice' || lv.orbDefaultInteraction === 'text') {
          setOrbDefaultInteraction(lv.orbDefaultInteraction);
        }
        if (lv.subtitles && typeof lv.subtitles === 'object' && !Array.isArray(lv.subtitles)) {
          patchLiveSubtitleStyle(lv.subtitles);
        }
      } catch {
        // Ignore offline hydration errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | null = null;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          resolve();
        }, ms);
      });

    const checkSpace = async () => {
      const data = await fetchSpaceWithRetry<SpaceStatusResponse>({
        fetchSpace: () => hubFetch('/api/space'),
        sleep,
        isCancelled: () => cancelled,
      });
      if (cancelled || !data?.ok) return;
      if (data.spaceDir) setHubWorkspaceDir(data.spaceDir);
      if (!data.initialized) {
        setOnboardingDefaultDir(data.defaultSpaceDir || data.spaceDir);
        if (!embedMode) {
          resetActivitySidebarStoreForTest();
          setOnboardingStepReq((prev) => ({
            step: 'login',
            seq: prev.seq + 1,
            reconfigure: false,
          }));
          setOsOnboardingOpen(true);
          try {
            localStorage.removeItem('hi0.onboarding.v1.done');
            sessionStorage.removeItem('hi0.stage.sessionId');
            sessionStorage.removeItem('hi0.browser.minimized');
          } catch {
            // Ignore storage errors
          }
        }
      } else {
        setOnboardingDefaultDir(null);
      }
    };

    void checkSpace();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [embedMode]);

  useEffect(() => {
    let cancelled = false;
    let initialConsoleBuildId: string | null = null;
    let pendingBuildReload = false;

    const triggerBuildReloadIfVisible = () => {
      if (cancelled || !pendingBuildReload) return;
      if (document.visibilityState !== 'visible') return;
      pendingBuildReload = false;
      requestAppReload(false);
    };

    const controlSocket = new ReconnectingWebSocket({
      url: () => {
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const controlQuery = mcpEmbedMode ? `?clientId=${encodeURIComponent(consoleClientId)}` : '';
        return appendViewerTokenToUrl(`${protocol}://${window.location.host}/ws/control${controlQuery}`);
      },
      onOpen: () => {
        setControlWsOpen(true);
        if (hubOfflineRef.current) {
          hubOfflineRef.current = false;
          setHubOffline(false);
          if (mcpEmbedMode && window.parent !== window) {
            try {
              window.parent.postMessage({ type: 'hi0-mcp-hub-offline', offline: false }, '*');
            } catch {
              // Ignore
            }
          }
          void refreshStatus();
          void refreshWallpaper();
        }
      },
      onMessage: (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as HubServerEvent & {
            consoleBuildId?: unknown;
          };
          if (msg.type === 'session.state') {
            const incomingBuildId =
              typeof msg.consoleBuildId === 'string' ? msg.consoleBuildId.trim() : '';
            if (incomingBuildId) {
              if (initialConsoleBuildId === null) {
                initialConsoleBuildId = incomingBuildId;
              } else if (shouldReloadForBuildId(initialConsoleBuildId, incomingBuildId)) {
                pendingBuildReload = true;
                triggerBuildReloadIfVisible();
              }
            }
            const incomingDeadline =
              msg.state === 'AWAITING_HUMAN' && msg.takeover && 'deadlineAt' in msg.takeover
                ? typeof msg.takeover.deadlineAt === 'number' &&
                  Number.isFinite(msg.takeover.deadlineAt)
                  ? msg.takeover.deadlineAt
                  : null
                : undefined;
            setHubControlPatch({
              controlState: msg.state,
              controlLocked: Boolean(msg.locked),
              ...(msg.state !== 'AWAITING_HUMAN'
                ? { waitingExternalTakeover: false, externalTakeoverDeadlineAt: null }
                : incomingDeadline !== undefined
                  ? {
                      waitingExternalTakeover: incomingDeadline !== null,
                      externalTakeoverDeadlineAt: incomingDeadline,
                    }
                  : {}),
            });
            if (msg.state !== 'AWAITING_HUMAN') {
              setTakeoverReason(null);
            } else {
              if (msg.takeover?.reason) {
                setTakeoverReason(msg.takeover.reason);
              }
              void refreshStatus();
            }
            if (msg.state !== 'AGENT_CONTROL') {
              setAgentActivity(null);
              setActionHighlight(null);
            } else {
              setBlockedNotice(null);
            }
          } else if (msg.type === 'runtime.readiness') {
            applyHubReadinessPatch({
              vm: msg.vm,
              bootstrap: msg.bootstrap,
            });
            if (msg.bootstrap) {
              latestBootstrapReadinessRef.current = msg.bootstrap;
              abyssBootstrapPushHandlerRef.current?.(msg.bootstrap);
            }
          } else if (msg.type === 'action.intent') {
            setAgentActivity({
              summary: msg.summary || `Agent · ${msg.tool}`,
              summaryI18n: msg.summaryI18n,
            });
            if (msg.highlight) {
              const incoming: LiveActivityHighlight = {
                ...msg.highlight,
                actionId: msg.actionId,
                tier: msg.tier,
                tool: msg.tool,
                summary: msg.summary,
                summaryI18n: msg.summaryI18n,
              };
              recordScopedHighlight(incoming);
            }
          } else if (msg.type === 'action.result') {
            setAgentActivity(null);
          } else if (msg.type === 'takeover.requested') {
            setTakeoverReason(msg.reason);
          } else if (msg.type === 'wallpaper.changed') {
            const resolvedUrl = msg.url ? appendViewerTokenToUrl(msg.url) : msg.url;
            setCustomWallpaperUrl(resolvedUrl);
            syncCustomWallpaper(msg.hasCustom ? resolvedUrl : null);
            syncServerWallpaperState(msg.state ?? null);
          } else {
            const ext = msg as unknown as {
              type?: string;
              theme?: unknown;
              preference?: unknown;
              locale?: unknown;
              voice?: unknown;
              model?: unknown;
              orbDefaultInteraction?: unknown;
              subtitles?: unknown;
              route?: unknown;
              action?: unknown;
              outputId?: unknown;
              title?: unknown;
              volume?: unknown;
              timerId?: unknown;
              label?: unknown;
            };
            if (ext.type === 'theme.changed') {
              const nextPref: ThemePreference | null = mcpEmbedMode
                ? ext.theme === 'light' || ext.theme === 'dark'
                  ? ext.theme
                  : null
                : ext.preference === 'light' || ext.preference === 'dark' || ext.preference === 'system'
                  ? ext.preference
                  : ext.theme === 'light' || ext.theme === 'dark'
                    ? ext.theme
                    : null;
              if (nextPref) {
                remoteThemeSyncRef.current = true;
                setThemePreference(nextPref);
              }
            } else if (ext.type === 'locale.changed') {
              if (ext.locale === 'zh-Hans' || ext.locale === 'en') {
                void setLocale(ext.locale, { persist: false, syncStorage: !mcpEmbedMode });
              }
            } else if (ext.type === 'live_voice.changed') {
              if (typeof ext.voice === 'string' && ext.voice.trim()) {
                setPreferredLiveVoice(ext.voice.trim());
              }
              if (ext.model === 'gemini-live-duplex-1' || ext.model === 'gemini-live-1') {
                writePersistedLiveVoiceModel(ext.model);
              }
              if (ext.orbDefaultInteraction === 'voice' || ext.orbDefaultInteraction === 'text') {
                setOrbDefaultInteraction(ext.orbDefaultInteraction);
              }
              if (ext.subtitles && typeof ext.subtitles === 'object' && !Array.isArray(ext.subtitles)) {
                patchLiveSubtitleStyle(ext.subtitles as Record<string, unknown>);
              }
            } else if (ext.type === 'ui.open_settings' && !mcpEmbedMode) {
              if (ext.route === 'close') {
                setSettingsOpen(false);
              } else if (isSettingsRouteId(ext.route)) {
                openSettingsAt(ext.route);
              }
            } else if (ext.type === 'ui.stage_control') {
              if (ext.action === 'clear_deliverables') {
                dismissSpatialDeliverable();
                setActiveArtifactWorkbench(null);
              } else if (ext.action === 'dismiss_deliverable') {
                const targetId = typeof ext.outputId === 'string' ? ext.outputId.trim() : '';
                const targetTitle = typeof ext.title === 'string' ? ext.title.trim() : '';
                if (targetId) {
                  dismissSpatialDeliverable(targetId);
                  setActiveArtifactWorkbench((prev) =>
                    prev && prev.artifactId === targetId ? null : prev,
                  );
                } else if (targetTitle) {
                  const queryLow = targetTitle.toLowerCase();
                  dismissSpatialDeliverableByTitle(targetTitle);
                  setActiveArtifactWorkbench((prev) => {
                    if (!prev) return null;
                    const wbTitle = (prev.title || '').trim().toLowerCase();
                    if (!wbTitle) return prev;
                    const matches = wbTitle.includes(queryLow) || queryLow.includes(wbTitle);
                    return matches ? null : prev;
                  });
                } else {
                  dismissSpatialDeliverable();
                  setActiveArtifactWorkbench(null);
                }
              } else if (
                ext.action === 'set_volume' &&
                typeof ext.volume === 'number' &&
                Number.isFinite(ext.volume)
              ) {
                writePersistedLiveVoiceVolume(ext.volume);
              }
            } else if (ext.type === 'ui.timer_fired' && !mcpEmbedMode) {
              const timerLabel =
                typeof ext.label === 'string' && ext.label.trim()
                  ? ext.label.trim()
                  : i18nT('desktop.timer.defaultLabel');
              const timerId =
                typeof ext.timerId === 'string' && ext.timerId.trim()
                  ? ext.timerId.trim()
                  : String(Date.now());
              pushDesktopToast(
                {
                  id: `timer_${timerId}`,
                  title: i18nT('desktop.timer.dueTitle'),
                  body: timerLabel,
                  tone: 'info',
                  createdAt: formatTime(Date.now(), {
                    hour: '2-digit',
                    minute: '2-digit',
                  }),
                },
                10_000,
              );
            } else if (ext.type === 'ui.spatial_deliverable') {
              const deliv = ext as unknown as {
                outputId?: unknown;
                sessionId?: unknown;
                kind?: unknown;
                title?: unknown;
                status?: unknown;
                phase?: unknown;
                milestone?: unknown;
                charsReceived?: unknown;
                attempt?: unknown;
                delta?: unknown;
                text?: unknown;
                html?: unknown;
                previewUrl?: unknown;
                artifactId?: unknown;
                artifactVersion?: unknown;
                source?: unknown;
                savedOutputPath?: unknown;
                sources?: unknown;
                final?: unknown;
                timestamp?: unknown;
              };
              const outputId = typeof deliv.outputId === 'string' ? deliv.outputId.trim() : '';
              const publishedArtifactId =
                typeof deliv.artifactId === 'string' && deliv.artifactId.trim()
                  ? deliv.artifactId.trim()
                  : '';
              if (deliv.source === 'artifact' && publishedArtifactId) {
                // Plan B + Multi-Task Spatial Order:
                // - Refresh in place if the user already has this exact Artifact open.
                // - Auto-open cleanly ONLY when the desktop foreground is idle.
                // - If the user is actively reading a browser, another Artifact, or Settings,
                //   NEVER hijack their screen—surface a quiet one-click arrival toast instead.
                notifyArtifactsChanged();
                const publishedTitle =
                  typeof deliv.title === 'string' && deliv.title.trim()
                    ? deliv.title.trim()
                    : publishedArtifactId;
                const publishedPreviewUrl =
                  typeof deliv.previewUrl === 'string' ? deliv.previewUrl : null;
                const fg = foregroundFocusRef.current;
                const sameArtifactOpen = fg.activeArtifactId === publishedArtifactId;
                const foregroundBusyElsewhere =
                  !sameArtifactOpen &&
                  (fg.browserVisible ||
                    Boolean(fg.activeArtifactId) ||
                    fg.quickLookOpen ||
                    fg.settingsOpen ||
                    fg.launcherOpen ||
                    fg.waylandVisible);
                if (foregroundBusyElsewhere) {
                  pushDesktopToast(
                    {
                      id: `artifact-ready-${publishedArtifactId}`,
                      title: t('activitySidebar.backgroundArtifactReady'),
                      body: publishedTitle,
                      tone: 'success',
                      actionLabel: t('activitySidebar.backgroundArtifactOpen'),
                      onAction: () => {
                        openArtifactWorkbench(publishedArtifactId, {
                          title: publishedTitle,
                          previewUrl: publishedPreviewUrl,
                        });
                      },
                    },
                    12_000,
                  );
                } else {
                  openArtifactWorkbench(publishedArtifactId, {
                    title: publishedTitle,
                    previewUrl: publishedPreviewUrl,
                  });
                }
              } else if (outputId) {
                const rawSources = Array.isArray(deliv.sources)
                  ? deliv.sources
                      .map((rawItem) => {
                        if (!rawItem || typeof rawItem !== 'object') return null;
                        const rec = rawItem as Record<string, unknown>;
                        const url = typeof rec.url === 'string' ? rec.url.trim() : '';
                        const domain = typeof rec.domain === 'string' ? rec.domain.trim() : '';
                        const label =
                          typeof rec.label === 'string' && rec.label.trim()
                            ? rec.label.trim()
                            : domain || url;
                        return url && /^https?:\/\//i.test(url)
                          ? { label, url, domain: domain || label }
                          : null;
                      })
                      .filter(
                        (item): item is { label: string; url: string; domain: string } =>
                          item !== null,
                      )
                  : undefined;
                const phase =
                  deliv.phase === 'generating' ||
                  deliv.phase === 'validating' ||
                  deliv.phase === 'repairing' ||
                  deliv.phase === 'revalidating'
                    ? deliv.phase
                    : undefined;
                const milestone =
                  deliv.milestone === 'markup' ||
                  deliv.milestone === 'styles' ||
                  deliv.milestone === 'logic'
                    ? deliv.milestone
                    : undefined;
                upsertSpatialDeliverableFromLiveOutput({
                  outputId,
                  kind:
                    deliv.kind === 'image'
                      ? 'image'
                      : deliv.kind === 'html'
                        ? 'html'
                        : 'hi0-ui',
                  ...(typeof deliv.title === 'string' && deliv.title.trim()
                    ? { title: deliv.title.trim() }
                    : {}),
                  ...(deliv.status === 'synthesizing' ||
                  deliv.status === 'streaming' ||
                  deliv.status === 'completed'
                    ? { status: deliv.status }
                    : {}),
                  ...(phase ? { phase } : {}),
                  ...(milestone ? { milestone } : {}),
                  ...(typeof deliv.charsReceived === 'number'
                    ? { charsReceived: deliv.charsReceived }
                    : {}),
                  ...(typeof deliv.attempt === 'number' ? { attempt: deliv.attempt } : {}),
                  ...(typeof deliv.delta === 'string' ? { delta: deliv.delta } : {}),
                  ...(typeof deliv.text === 'string' ? { text: deliv.text } : {}),
                  ...(typeof deliv.html === 'string' ? { html: deliv.html } : {}),
                  ...(typeof deliv.previewUrl === 'string'
                    ? { previewUrl: deliv.previewUrl }
                    : {}),
                  ...(typeof deliv.artifactId === 'string' && deliv.artifactId.trim()
                    ? { artifactId: deliv.artifactId.trim() }
                    : {}),
                  ...(typeof deliv.artifactVersion === 'number' && deliv.artifactVersion > 0
                    ? { artifactVersion: deliv.artifactVersion }
                    : {}),
                  ...(typeof deliv.savedOutputPath === 'string'
                    ? { savedOutputPath: deliv.savedOutputPath }
                    : {}),
                  ...(rawSources && rawSources.length > 0 ? { sources: rawSources } : {}),
                  final: Boolean(deliv.final),
                  ...(typeof deliv.sessionId === 'string'
                    ? { sessionId: deliv.sessionId }
                    : {}),
                  ...(typeof deliv.timestamp === 'number'
                    ? { updatedAt: deliv.timestamp }
                    : {}),
                });
                if (publishedArtifactId) {
                  notifyArtifactsChanged();
                }
              }
            }
          }
        } catch {
          // Ignore
        }
      },
      onClose: () => {
        if (cancelled) return;
        setControlWsOpen(false);
        void hubFetch('/api/health', { cache: 'no-store', timeoutMs: 3_000 })
          .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            if (mcpEmbedMode && window.parent !== window) {
              void hubFetch('/api/status', { cache: 'no-store', timeoutMs: 3_000 })
                .then((sr) => {
                  if (!cancelled && sr.status === 401) {
                    requestMcpViewerTokenRefresh();
                  }
                })
                .catch(() => undefined);
            }
          })
          .catch(() => {
            if (cancelled) return;
            if (!hubOfflineRef.current) {
              hubOfflineRef.current = true;
              setHubOffline(true);
              if (mcpEmbedMode && window.parent !== window) {
                try {
                  window.parent.postMessage({ type: 'hi0-mcp-hub-offline', offline: true }, '*');
                } catch {
                  // Ignore
                }
              }
            }
          });
      },
      onWake: () => {
        if (pendingBuildReload) {
          triggerBuildReloadIfVisible();
          return false;
        }
        return true;
      },
    });

    wsRef.current = controlSocket;

    const unsubDeliverableCancel = subscribeSpatialDeliverableCancel((outputId) => {
      controlSocket.sendJson({
        type: 'ui.cancel_deliverable',
        ...(outputId ? { outputId } : {}),
      });
    });

    const unsubViewerToken = onMcpViewerTokenChange(() => {
      if (cancelled) return;
      void refreshStatus();
      controlSocket.reconnectNow();
    });

    controlSocket.start();

    return () => {
      cancelled = true;
      setControlWsOpen(false);
      unsubDeliverableCancel();
      unsubViewerToken();
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (wsRef.current === controlSocket) {
        wsRef.current = null;
      }
      controlSocket.dispose();
    };
  }, [mcpEmbedMode, consoleClientId]);

  useEffect(() => {
    if (mcpEmbedMode) return;
    const activitySocket = new ReconnectingWebSocket({
      url: () => {
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        return appendViewerTokenToUrl(`${protocol}://${window.location.host}/ws/activity`);
      },
      onMessage: (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as
            | {
                type: 'activity.snapshot';
                entries: LiveActivityEntry[];
                recentOutputs: LiveWorkspaceOutput[];
                recentClients: Array<{ name: string; lastSeenAt: number }>;
                pendingFolderLinkRequests?: PendingHostFolderLinkRequest[];
                liveHierarchies?: LiveActivityHierarchy[];
              }
            | { type: 'activity.start'; entry: LiveActivityEntry; liveHierarchy?: LiveActivityHierarchy }
            | { type: 'activity.chunk'; actionId: string; stream: 'stdout' | 'stderr'; chunk: string }
            | {
                type: 'activity.highlight';
                actionId: string;
                userId?: string;
                userDisplayName?: string;
                userColor?: string;
                tier: LiveActivityHighlight['tier'];
                tool: string;
                summary: string;
                summaryI18n?: ActivitySummaryI18n;
                highlight: LiveActivityHighlight;
              }
            | {
                type: 'activity.done';
                entry: LiveActivityEntry;
                recentOutputs?: LiveWorkspaceOutput[];
                liveHierarchy?: LiveActivityHierarchy;
              }
            | {
                type: 'activity.blocked';
                actionId: string;
                client: string;
                tool: string;
                summary: string;
                summaryI18n?: ActivitySummaryI18n;
                at: number;
              }
            | {
                type: 'space.folder_link.requested';
                request: PendingHostFolderLinkRequest;
              }
            | {
                type: 'space.folder_link.resolved';
                id: string;
                decision: 'allow' | 'deny';
              };

          if (msg.type === 'activity.snapshot') {
            applyActivitySnapshot(
              Array.isArray(msg.entries) ? msg.entries : [],
              Array.isArray(msg.liveHierarchies) ? msg.liveHierarchies : undefined,
            );
            const incomingOutputs = Array.isArray(msg.recentOutputs) ? msg.recentOutputs : [];
            recentOutputsRef.current = incomingOutputs;
            setRecentOutputs(incomingOutputs);
            if (!activitySnapshotReadyRef.current) {
              activitySnapshotReadyRef.current = true;
              const runStartFloor = agentRunStartedAtRef.current - 2_000;
              for (const item of incomingOutputs) {
                if (item.isDirectory) continue;
                const rel = normalizeWorkspaceRel(item.path);
                if (item.mtimeMs < runStartFloor && !agentRunBaselineRef.current.has(rel)) {
                  agentRunBaselineRef.current.set(rel, item.mtimeMs);
                }
              }
            }
            // Seed baseline watermark once on first launch so historical workspace files never show a stale badge
            setOutputsSeenAtMs((prev) => {
              if (prev !== null) return prev;
              const baseline = Math.max(Date.now(), computeMaxOutputMtimeMs(incomingOutputs));
              writeOutputsSeenAtMs(baseline);
              return baseline;
            });
            setRecentMcpClients(Array.isArray(msg.recentClients) ? msg.recentClients : []);
            if (Array.isArray(msg.pendingFolderLinkRequests)) {
              setPendingFolderLinks(msg.pendingFolderLinkRequests);
            }
          } else if (msg.type === 'space.folder_link.requested') {
            setPendingFolderLinks((prev) => [
              ...prev.filter((r) => r.id !== msg.request.id),
              msg.request,
            ]);
          } else if (msg.type === 'space.folder_link.resolved') {
            setPendingFolderLinks((prev) => prev.filter((r) => r.id !== msg.id));
            if (msg.decision === 'allow') {
              void refreshStatus();
            }
          } else if (msg.type === 'activity.start') {
            applyActivityStart(msg.entry, msg.liveHierarchy);
            if (msg.entry.client !== 'hi0-builtin') {
              setRecentMcpClients((prev) => [
                { name: msg.entry.client, lastSeenAt: Date.now() },
                ...prev.filter((c) => c.name !== msg.entry.client),
              ].slice(0, 8));
            }
          } else if (msg.type === 'activity.chunk') {
            appendActivityChunk(msg.actionId, msg.chunk);
          } else if (msg.type === 'activity.highlight') {
            const incoming: LiveActivityHighlight = {
              ...msg.highlight,
              actionId: msg.actionId,
              userId: msg.userId,
              userDisplayName: msg.userDisplayName,
              userColor: msg.userColor,
              tier: msg.tier,
              tool: msg.tool,
              summary: msg.summary,
              summaryI18n: msg.summaryI18n,
            };
            recordScopedHighlight(incoming);
          } else if (msg.type === 'activity.done') {
            applyActivityDone(msg.entry, msg.liveHierarchy);
            if (Array.isArray(msg.recentOutputs)) {
              setRecentOutputs(msg.recentOutputs);
            }
          } else if (msg.type === 'activity.blocked') {
            setBlockedNotice({
              actionId: msg.actionId,
              client: msg.client,
              tool: msg.tool,
              summary: msg.summary,
              summaryI18n: msg.summaryI18n,
              at: msg.at,
            });
          }
        } catch {
          // Ignore malformed activity frames
        }
      },
    });

    activitySocket.start();
    return () => {
      activitySocket.dispose();
    };
  }, [mcpEmbedMode]);

  const launcherInteractionBlocked =
    controlState === 'AGENT_CONTROL' ||
    controlState === 'AWAITING_HUMAN' ||
    (!embedMode && (onboardingDefaultDir !== null || osOnboardingOpen));

  useEscapeLayer(
    launcherOpen && !launcherInteractionBlocked,
    ESCAPE_LAYER_PRIORITY.LAUNCHER,
    () => setLauncherOpen(false),
  );

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (launcherInteractionBlocked) {
        return;
      }
      if (
        !embedMode &&
        (ev.metaKey || ev.ctrlKey) &&
        !ev.altKey &&
        (ev.key.toLowerCase() === 'k' || ev.key.toLowerCase() === 'j')
      ) {
        setContextMenu(null);
        return;
      }
      if (embedMode && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        if (settingsOpen) return;
        ev.preventDefault();
        setLauncherOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [launcherInteractionBlocked, embedMode, settingsOpen]);

  useEffect(() => {
    if (controlState !== 'AGENT_CONTROL') return;
    setLauncherOpen(false);
    setContextMenu(null);
  }, [controlState]);

  const handoffVisible = controlState === 'AWAITING_HUMAN';
  const folderApprovalVisible = pendingFolderLinks.length > 0;

  useEffect(() => {
    if (!handoffVisible) {
      handoffAutoRaisedRef.current = false;
      return;
    }
    if (handoffAutoRaisedRef.current) return;
    const targetApp = 'chromium';
    const targetInfo = apps.find((a) => a.id === targetApp);
    const matched = findMatchingWindows(windows, targetInfo ?? targetApp);
    if (matched.length > 0) {
      matched[0].raise();
      handoffAutoRaisedRef.current = true;
    }
  }, [handoffVisible, apps, windows]);

  useEffect(() => {
    if (launcherOpen) {
      setSearchQuery('');
    }
  }, [launcherOpen]);

  const sendControl = useCallback((cmd: unknown): boolean => {
    return wsRef.current?.sendJson(cmd) ?? false;
  }, []);

  const handleTakeover = useCallback(
    (locked = true) => {
      lastHumanInputAtRef.current = Date.now();
      const prevSnap = getHubStatusSnapshot();
      const prevControl = {
        controlState: prevSnap.controlState,
        controlLocked: prevSnap.controlLocked,
        waitingExternalTakeover: prevSnap.waitingExternalTakeover,
      };
      setHubControlPatch({ controlState: 'HUMAN_TAKEOVER', controlLocked: locked });
      const sent = sendControl({ type: 'control.takeover', clientId: consoleClientId, locked });
      if (!sent) {
        void (async () => {
          try {
            const res = await hubFetch('/api/control/takeover', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ clientId: consoleClientId, locked }),
            });
            const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
            if (!res.ok || data?.ok === false) {
              setHubControlPatch(prevControl);
              notifyWarning(
                t('feedback.agentControlFailed'),
                data?.error ?? t('desktop.error.serviceUnavailable'),
              );
            }
          } catch {
            setHubControlPatch(prevControl);
            notifyWarning(t('feedback.agentControlFailed'), t('desktop.error.serviceUnavailable'));
          }
        })();
      }
    },
    [sendControl, consoleClientId, notifyWarning, t],
  );

  const handleLockHuman = useCallback(() => {
    handleTakeover(true);
  }, [handleTakeover]);

  const handleUnlockHuman = useCallback(() => {
    handleTakeover(false);
  }, [handleTakeover]);

  const handleHandback = useCallback(() => {
    const sent = sendControl({
      type: 'control.handback',
      clientId: consoleClientId,
      clearClipboard: true,
    });
    if (!sent) {
      void (async () => {
        try {
          const res = await hubFetch('/api/control/handback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientId: consoleClientId }),
          });
          const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
          if (!res.ok || data?.ok === false) {
            notifyWarning(
              t('feedback.agentControlFailed'),
              data?.error ?? t('desktop.error.serviceUnavailable'),
            );
          }
        } catch {
          notifyWarning(t('feedback.agentControlFailed'), t('desktop.error.serviceUnavailable'));
        }
      })();
    }
  }, [sendControl, consoleClientId, notifyWarning, t]);

  const handlePauseAgent = useCallback(() => {
    const shellSnap = getManagedAgentShellSnapshot();
    const managedRunning =
      shellSnap.activeSession?.status === 'running' ||
      shellSnap.activeSession?.status === 'waiting_question' ||
      shellSnap.stageSession?.status === 'running' ||
      shellSnap.stageSession?.status === 'waiting_question';
    if (managedRunning) {
      void managedActions.cancel();
    }
    const hasRunningExternalMcp = getActivityEntriesSnapshot().some(
      (entry) => entry.status === 'running' && Boolean(entry.client) && entry.client !== 'hi0-builtin',
    );
    if (managedRunning && !hasRunningExternalMcp) {
      handleTakeover(false);
      return;
    }
    const prevSnap = getHubStatusSnapshot();
    const prevControl = {
      controlState: prevSnap.controlState,
      controlLocked: prevSnap.controlLocked,
      waitingExternalTakeover: prevSnap.waitingExternalTakeover,
    };
    setHubControlPatch({ controlState: 'PAUSED' });
    const sent = sendControl({ type: 'control.pause', clientId: consoleClientId });
    if (!sent) {
      void (async () => {
        try {
          const res = await hubFetch('/api/control/pause', { method: 'POST' });
          const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
          if (!res.ok || data?.ok === false) {
            setHubControlPatch(prevControl);
            notifyWarning(
              t('feedback.agentControlFailed'),
              data?.error ?? t('desktop.error.serviceUnavailable'),
            );
          }
        } catch {
          setHubControlPatch(prevControl);
          notifyWarning(t('feedback.agentControlFailed'), t('desktop.error.serviceUnavailable'));
        }
      })();
    }
  }, [consoleClientId, handleTakeover, managedActions, notifyWarning, sendControl, t]);

  const handleResumeAgent = useCallback(() => {
    const sent = sendControl({ type: 'control.resume', clientId: consoleClientId });
    if (!sent) {
      void (async () => {
        try {
          const res = await hubFetch('/api/control/resume', { method: 'POST' });
          const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
          if (!res.ok || data?.ok === false) {
            notifyWarning(
              t('feedback.agentControlFailed'),
              data?.error ?? t('desktop.error.serviceUnavailable'),
            );
          }
        } catch {
          notifyWarning(t('feedback.agentControlFailed'), t('desktop.error.serviceUnavailable'));
        }
      })();
    }
  }, [sendControl, consoleClientId, notifyWarning, t]);

  // Mark workspace outputs as seen whenever the user is viewing the Historical Tasks panel
  useEffect(() => {
    if (nativeApps.activity.open && !nativeApps.activity.minimized) {
      markOutputsSeen(recentOutputs);
    }
  }, [nativeApps.activity.open, nativeApps.activity.minimized, recentOutputs, markOutputsSeen]);

  // Auto-open Quick Look preview for the primary deliverable when an Agent task finishes
  const prevControlStateForPreviewRef = useRef<ControlState | null>(null);
  const activitySnapshotReadyRef = useRef(false);
  const agentRunStartedAtRef = useRef<number>(Date.now());
  const agentRunBaselineRef = useRef<Map<string, number>>(new Map());
  const lastAutoPreviewSigRef = useRef<string | null>(null);
  const controlLockedRef = useRef(controlLocked);
  controlLockedRef.current = controlLocked;
  const quickLookPathRef = useRef(quickLookPath);
  quickLookPathRef.current = quickLookPath;
  const foregroundFocusRef = useRef({
    browserVisible: false,
    activeArtifactId: null as string | null,
    quickLookOpen: false,
    settingsOpen: false,
    launcherOpen: false,
    waylandVisible: false,
  });
  foregroundFocusRef.current = {
    browserVisible: browserCanvasSummary.stageVisible || browserCanvasSummary.overviewActive,
    activeArtifactId: activeArtifactWorkbench?.artifactId ?? null,
    quickLookOpen: Boolean(quickLookPath),
    settingsOpen,
    launcherOpen,
    waylandVisible: windows.some((w) => !w.minimized),
  };
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;

  useEffect(() => {
    if (!statusReady) return;
    const prev = prevControlStateForPreviewRef.current;
    prevControlStateForPreviewRef.current = controlState;

    const rankPreviewable = (item: Pick<LiveWorkspaceOutput, 'name'>): number => {
      const ext = extOfName(item.name);
      if (ext === '.html' || ext === '.htm') return 1;
      if (isImageFile(item.name)) return 2;
      if (ext === '.pdf') return 3;
      if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 4;
      if (ext === '.csv' || ext === '.tsv' || ext === '.xlsx' || ext === '.xlsm') return 5;
      if (classifyWorkspaceFile(item.name).isCode) return 6;
      return -1;
    };

    const snapshotOutputs = () =>
      new Map(
        recentOutputsRef.current
          .filter((o) => !o.isDirectory)
          .map((o) => [normalizeWorkspaceRel(o.path), o.mtimeMs]),
      );

    if (prev === null) {
      if (controlState === 'AGENT_CONTROL') {
        agentRunStartedAtRef.current = Date.now();
        agentRunBaselineRef.current = snapshotOutputs();
      }
      return;
    }

    if (prev !== 'AGENT_CONTROL' && controlState === 'AGENT_CONTROL') {
      if (quickLookAutoOpenedRef.current) {
        // Agent resumed after a brief mid-task yield: hide auto-preview and allow it to re-open on true completion
        quickLookAutoOpenedRef.current = false;
        lastAutoPreviewSigRef.current = null;
        setQuickLookPath(null);
        setQuickLookSiblings(null);
      } else if (prev !== 'AWAITING_HUMAN') {
        agentRunStartedAtRef.current = Date.now();
        agentRunBaselineRef.current = snapshotOutputs();
      }
      return;
    }

    if (
      prev === 'AGENT_CONTROL' &&
      controlState === 'HUMAN_TAKEOVER' &&
      !controlLockedRef.current &&
      activitySnapshotReadyRef.current &&
      Date.now() - lastHumanInputAtRef.current >= 1500
    ) {
      if (quickLookPathRef.current || settingsOpenRef.current) {
        return;
      }
      const baseline = agentRunBaselineRef.current;
      const runStartFloor = agentRunStartedAtRef.current - 2_000;
      const candidates = recentOutputsRef.current
        .filter((o) => {
          if (o.isDirectory) return false;
          // Never auto-open historical deliverables modified before this Agent run started
          if (o.mtimeMs < runStartFloor) return false;
          const rel = normalizeWorkspaceRel(o.path);
          const prevMtime = baseline.get(rel);
          if (prevMtime !== undefined && o.mtimeMs <= prevMtime) return false;
          return rankPreviewable(o) >= 0;
        })
        .sort((a, b) => {
          const aDeclared = a.title ? 0 : 1;
          const bDeclared = b.title ? 0 : 1;
          if (aDeclared !== bDeclared) return aDeclared - bDeclared;
          const rankDiff = rankPreviewable(a) - rankPreviewable(b);
          if (rankDiff !== 0) return rankDiff;
          return b.mtimeMs - a.mtimeMs;
        });

      const best = candidates[0];
      if (!best) return;
      const targetRel = normalizeWorkspaceRel(best.path);
      const sig = `${targetRel}:${Math.round(best.mtimeMs)}`;
      if (lastAutoPreviewSigRef.current === sig) return;

      const timer = window.setTimeout(() => {
        if (
          prevControlStateForPreviewRef.current !== 'HUMAN_TAKEOVER' ||
          controlLockedRef.current ||
          quickLookPathRef.current ||
          settingsOpenRef.current
        ) {
          return;
        }
        lastAutoPreviewSigRef.current = sig;
        quickLookAutoOpenedRef.current = true;
        setQuickLookSiblings(null);
        setQuickLookPath(targetRel);
        markOutputsSeen();
      }, 320);

      return () => window.clearTimeout(timer);
    }
  }, [controlState, statusReady, markOutputsSeen]);

  async function handleOpenWorkspaceOutput(workspacePath: string) {
    markOutputsSeen();
    const cleanRel = workspacePath.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
    const cls = classifyWorkspaceFile(cleanRel);
    if (cls.kind === 'video' || cls.kind === 'archive' || cls.kind === 'installer' || cls.kind === 'binary') {
      const ok = await openInFinder(cleanRel);
      if (!ok) {
        notifyWarning(t('feedback.finderOpenFailed'), workspacePath);
      }
      return;
    }
    if (cls.kind === 'preview' || cls.kind === 'editor' || cls.kind === 'browser') {
      openQuickLook(cleanRel);
      return;
    }
    if (!cleanRel || workspacePath.trim().endsWith('/')) {
      const ok = await openInFinder(cleanRel.replace(/\/+$/, ''));
      if (!ok) {
        notifyWarning(t('feedback.finderOpenFailed'), workspacePath);
      }
      return;
    }
    try {
      const res = await hubFetch('/api/workspace/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: workspacePath }),
      });
      const body = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !body.ok) {
        pushDesktopToast({
          id: `open-out-err-${Date.now()}`,
          title: t('desktop.output.openFailed'),
          body: body.error ?? workspacePath,
          tone: 'warning',
          createdAt: new Date().toISOString(),
        });
      } else {
        setFocusedNativeApp(null);
      }
      await refreshStatus();
    } catch {
      pushDesktopToast({
        id: `open-out-err-${Date.now()}`,
        title: t('desktop.error.serviceUnavailable'),
        body: workspacePath,
        tone: 'warning',
        createdAt: new Date().toISOString(),
      });
    }
  }

  async function launchApp(id: RuntimeAppId) {
    if (id === 'files') {
      setLauncherOpen(false);
      setActivityDrawerOpen(false);
      openNativeApp('activity', ACTIVITY_OUTPUTS_TARGET);
      return;
    }
    const nativeId = mapRuntimeIdToNativeApp(id);
    if (nativeId) {
      setLauncherOpen(false);
      openNativeApp(nativeId);
      return;
    }

    const entry = apps.find((a) => a.id === id);
    if (entry && (!isDesktopGuiApp(entry) || !entry.installed)) {
      return;
    }
    if (entry && entry.installed) {
      const existing = findMatchingWindows(windows, entry);
      if (existing.length > 0) {
        setLauncherOpen(false);
        setFocusedNativeApp(null);
        const target = existing.find((w) => !w.minimized) ?? existing[0];
        target.setVisible(true);
        if (target.minimized) target.restore();
        target.raise();
        return;
      }
    }

    setLauncherOpen(false);
    if (controlState === 'AGENT_CONTROL') {
      return;
    }
    setFocusedNativeApp(null);

    const existing = findMatchingWindows(windows, entry ?? id);
    if (existing.length > 0) {
      existing[0].raise();
    } else if (id === 'chromium' && hostBrowserOpenRef.current) {
      markLaunching(id);
      try {
        const opened = await hostBrowserOpenRef.current();
        if (!opened) {
          clearLaunching(id);
        }
      } catch {
        clearLaunching(id);
      }
    } else {
      markLaunching(id);
      try {
        const res = await hubFetch('/api/apps/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ app: id }),
        });
        const body = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          error?: string;
          code?: string;
          title?: string;
          reason?: string;
          suggestion?: string;
          detectedAt?: number;
        };
        if (!res.ok || !body.ok) {
          clearLaunching(id);
          if (body.code === 'WAYLAND_INCOMPATIBLE') {
            if (body.detectedAt) {
              seenLaunchIssuesRef.current.add(`${id}:${body.detectedAt}`);
            }
            const label = body.title || (entry ? formatAppTitle(entry, locale) : id);
            pushDesktopToast(
              {
                id: `launch-incompat-${Date.now()}`,
                title: t('desktop.launch.waylandIncompatibleTitle', { label }),
                body: t('desktop.launch.waylandIncompatibleReason'),
                tone: 'warning',
                createdAt: new Date().toISOString(),
              },
              11000,
            );
          } else {
            const localizedLaunchError = body.error
              ? formatUserError(body.error, {
                  fallbackMessage: t('desktop.launch.launchFailed'),
                  locale,
                }).summary
              : t('desktop.launch.launchFailed');
            pushDesktopToast({
              id: `launch-err-${Date.now()}`,
              title: t('desktop.launch.openFailed', {
                name: entry ? formatAppTitle(entry, locale) : id,
              }),
              body: localizedLaunchError,
              tone: 'warning',
              createdAt: new Date().toISOString(),
            });
          }
        } else if (!entry?.preinstalled) {
          window.setTimeout(() => {
            void refreshStatus();
          }, 2400);
        }
        await refreshStatus();
      } catch {
        clearLaunching(id);
        pushDesktopToast({
          id: `launch-net-err-${Date.now()}`,
          title: t('desktop.launch.openFailed', {
            name: entry ? formatAppTitle(entry, locale) : id,
          }),
          body: t('desktop.error.serviceUnavailable'),
          tone: 'warning',
          createdAt: new Date().toISOString(),
        });
      }
    }
  }

  function handleDockAppClick(item: GuestAppInfo) {
    if (controlState === 'AGENT_CONTROL') {
      return;
    }
    const nativeId = mapRuntimeIdToNativeApp(item.id);
    if (nativeId) {
      const st = nativeApps[nativeId];
      if (!st.open) {
        openNativeApp(nativeId);
      } else if (st.minimized || focusedNativeApp !== nativeId) {
        focusNativeApp(nativeId);
      } else {
        minimizeNativeApp(nativeId);
      }
      return;
    }

    const hadNativeFocus = focusedNativeApp !== null;
    if (hadNativeFocus) {
      setFocusedNativeApp(null);
    }
    const matched = findMatchingWindows(windows, item);
    if (matched.length === 0) {
      void launchApp(item.id);
      return;
    }
    const target = matched[0];
    if (!hadNativeFocus && target.focused && !target.minimized) {
      target.minimize();
    } else {
      target.raise();
    }
  }

  async function handleUninstallApp(id: string) {
    if (uninstallingAppId === id) return;
    setUninstallingAppId(id);
    try {
      const res = await hubFetch('/api/apps/uninstall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: id }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        apps?: GuestAppInfo[];
        error?: string;
      };
      if (res.ok && data.ok) {
        setPinnedDockIds((prev) => {
          const next = prev.filter((itemId) => itemId !== id);
          try {
            localStorage.setItem('hi0.dock.pinned', JSON.stringify(next));
          } catch {
            // Ignore
          }
          return next;
        });
        if (Array.isArray(data.apps)) {
          setHubApps(data.apps);
        } else {
          await refreshStatus();
        }
      } else {
        if (data.error) {
          pushDesktopToast({
            id: `uninstall-err-${Date.now()}`,
            title: t('menu.app.uninstall'),
            body: data.error,
            tone: 'warning',
            createdAt: new Date().toISOString(),
          });
        }
        await refreshStatus();
      }
    } catch {
      pushDesktopToast({
        id: `uninstall-net-err-${Date.now()}`,
        title: t('menu.app.uninstall'),
        body: t('desktop.error.serviceUnavailable'),
        tone: 'warning',
        createdAt: new Date().toISOString(),
      });
    } finally {
      setUninstallingAppId(null);
    }
  }

  async function handleWallpaperFile(file: File | undefined) {
    if (!file) return;
    setUploadingWallpaper(true);
    try {
      const res = await hubFetch('/api/wallpaper', {
        method: 'POST',
        headers: {
          'Content-Type': detectImageMime(file),
        },
        body: file,
      });
      const body = (await res.json().catch(() => ({ ok: false }))) as WallpaperResponse & {
        error?: string;
      };
      if (!res.ok || !body.ok || !body.url) {
        notifyWarning(
          t('feedback.wallpaperUploadFailed'),
          body.error ?? t('desktop.error.serviceUnavailable'),
        );
        return;
      }
      const resolvedUrl = appendViewerTokenToUrl(body.url);
      setCustomWallpaperUrl(resolvedUrl);
      syncCustomWallpaper(resolvedUrl);
      void selectWallpaper({ kind: 'custom' });
    } catch {
      notifyWarning(t('feedback.wallpaperUploadFailed'), t('desktop.error.serviceUnavailable'));
    } finally {
      setUploadingWallpaper(false);
    }
  }

  async function handleRemoveCustomWallpaper() {
    const prevWallpaperUrl = customWallpaperUrl;
    setCustomWallpaperUrl(null);
    syncCustomWallpaper(null);
    try {
      const res = await hubFetch('/api/wallpaper', { method: 'DELETE' });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || data?.ok === false) {
        setCustomWallpaperUrl(prevWallpaperUrl);
        syncCustomWallpaper(prevWallpaperUrl);
        notifyWarning(
          t('feedback.wallpaperRemoveFailed'),
          data?.error ?? t('desktop.error.serviceUnavailable'),
        );
      }
    } catch {
      setCustomWallpaperUrl(prevWallpaperUrl);
      syncCustomWallpaper(prevWallpaperUrl);
      notifyWarning(t('feedback.wallpaperRemoveFailed'), t('desktop.error.serviceUnavailable'));
    }
  }

  async function handlePauseVm() {
    setPausing(true);
    try {
      const res = await hubFetch('/api/session/pause', { method: 'POST' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        pushDesktopToast({
          id: `pause-err-${Date.now()}`,
          title: t('settings.general.pauseFailed'),
          body: data.error ?? t('desktop.error.serviceUnavailable'),
          tone: 'warning',
          createdAt: new Date().toISOString(),
        });
        return;
      }
      setWindows([]);
      await refreshStatus();
      pushDesktopToast({
        id: `pause-ok-${Date.now()}`,
        title: t('settings.general.pauseSuccess'),
        tone: 'info',
        createdAt: new Date().toISOString(),
      });
    } catch {
      pushDesktopToast({
        id: `pause-net-err-${Date.now()}`,
        title: t('settings.general.pauseFailed'),
        body: t('desktop.error.serviceUnavailable'),
        tone: 'warning',
        createdAt: new Date().toISOString(),
      });
    } finally {
      setPausing(false);
    }
  }

  async function handleResumeVm() {
    setResuming(true);
    try {
      const res = await hubFetch('/api/session/resume', { method: 'POST' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        pushDesktopToast({
          id: `resume-err-${Date.now()}`,
          title: t('settings.general.resumeFailed'),
          body: data.error ?? t('desktop.error.serviceUnavailable'),
          tone: 'warning',
          createdAt: new Date().toISOString(),
        });
        return;
      }
      setWindows([]);
      await refreshStatus();
      pushDesktopToast({
        id: `resume-ok-${Date.now()}`,
        title: t('settings.general.resumeSuccess'),
        tone: 'info',
        createdAt: new Date().toISOString(),
      });
    } catch {
      pushDesktopToast({
        id: `resume-net-err-${Date.now()}`,
        title: t('settings.general.resumeFailed'),
        body: t('desktop.error.serviceUnavailable'),
        tone: 'warning',
        createdAt: new Date().toISOString(),
      });
    } finally {
      setResuming(false);
    }
  }

  async function handleRestartVm() {
    setRestarting(true);
    try {
      const res = await hubFetch('/api/session/restart', { method: 'POST' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        pushDesktopToast({
          id: `restart-err-${Date.now()}`,
          title: t('settings.general.restartFailed'),
          body: data.error ?? t('desktop.error.serviceUnavailable'),
          tone: 'warning',
          createdAt: new Date().toISOString(),
        });
        return;
      }
      setWindows([]);
      await refreshStatus();
      pushDesktopToast({
        id: `restart-ok-${Date.now()}`,
        title: t('settings.general.restartSuccess'),
        tone: 'info',
        createdAt: new Date().toISOString(),
      });
    } catch {
      pushDesktopToast({
        id: `restart-net-err-${Date.now()}`,
        title: t('settings.general.restartFailed'),
        body: t('desktop.error.serviceUnavailable'),
        tone: 'warning',
        createdAt: new Date().toISOString(),
      });
    } finally {
      setRestarting(false);
    }
  }

  async function handleResetVm() {
    setResetting(true);
    try {
      const res = await hubFetch('/api/session/reset', { method: 'POST' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        pushDesktopToast({
          id: `reset-err-${Date.now()}`,
          title: t('settings.general.resetFailed'),
          body: data.error ?? t('desktop.error.serviceUnavailable'),
          tone: 'warning',
          createdAt: new Date().toISOString(),
        });
        return;
      }
      setWindows([]);
      await refreshStatus();
      pushDesktopToast({
        id: `reset-ok-${Date.now()}`,
        title: t('settings.general.resetSuccess'),
        tone: 'info',
        createdAt: new Date().toISOString(),
      });
    } catch {
      pushDesktopToast({
        id: `reset-net-err-${Date.now()}`,
        title: t('settings.general.resetFailed'),
        body: t('desktop.error.serviceUnavailable'),
        tone: 'warning',
        createdAt: new Date().toISOString(),
      });
    } finally {
      setResetting(false);
    }
  }

  async function applySpaceSelection(nextDir: string) {
    const trimmed = nextDir.trim();
    if (!trimmed) return;
    try {
      const result = await selectSpaceDir(trimmed);
      if (!result.ok || !result.spaceDir) {
        notifyWarning(
          t('space.switchError'),
          result.error ?? t('desktop.error.serviceUnavailable'),
        );
        return;
      }
      setHubWorkspaceDir(result.spaceDir);
      setHubBootstrapIssue(null);
      void refreshMcpClients();
      if (!waylandReady) {
        void hubFetch('/api/system/bootstrap/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ forceRetry: true }),
        }).catch(() => null);
      }
      await refreshStatus();
    } catch {
      notifyWarning(t('space.switchError'), t('desktop.error.serviceUnavailable'));
    }
  }

  async function handleChangeSpaceDir() {
    if (typeof window.hi0Native?.pickFolder === 'function') {
      try {
        const picked = await window.hi0Native.pickFolder();
        if (picked) {
          await applySpaceSelection(picked);
        }
      } catch {
        // Ignore picker cancellation or failure
      }
    }
  }

  async function handleRetryBootstrapFromStage() {
    if (retryingBootstrap) return;
    setRetryingBootstrap(true);
    setHubBootstrapIssue(null);
    try {
      await hubFetch('/api/system/bootstrap/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceRetry: true }),
      });
      await refreshStatus();
    } catch {
      // Next status poll will surface any persistent issue
    } finally {
      setRetryingBootstrap(false);
    }
  }

  async function handleOpenExternalUrl(url: string) {
    try {
      const res = await hubFetch('/api/system/open-external', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      if (res.ok) return;
    } catch {
      // Fallback below
    }
    let safeExternalUrl: string | null = null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        safeExternalUrl = parsed.toString();
      }
    } catch {
      safeExternalUrl = null;
    }
    if (!safeExternalUrl) return;
    if (mcpEmbedMode && window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'hi0-mcp-open-url', url: safeExternalUrl }, '*');
        return;
      } catch {
        // Fall through to window.open
      }
    }
    window.open(safeExternalUrl, '_blank', 'noopener,noreferrer');
  }

  async function handleOpenSpaceFinder() {
    const ok = await openInFinder();
    if (!ok) {
      notifyWarning(t('feedback.finderOpenFailed'), workspaceDir || undefined);
    }
  }

  const pinnedDockSet = useMemo(() => new Set(pinnedDockIds), [pinnedDockIds]);

  const togglePinDock = useCallback((appId: string) => {
    setPinnedDockIds((prev) => {
      const next = prev.includes(appId) ? prev.filter((id) => id !== appId) : [...prev, appId];
      try {
        localStorage.setItem('hi0.dock.pinned', JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }, []);

  const fullscreenWindow = useMemo(
    () => windows.find((w) => w.fullscreen && !w.minimized) ?? null,
    [windows],
  );

  useEffect(() => {
    if (!fullscreenWindow) {
      setDockPeek(false);
      setFsBarPeek(false);
    }
  }, [fullscreenWindow]);

  const dockAppsPool = useMemo<GuestAppInfo[]>(
    () => [
      ...apps,
      {
        id: '__hi0_activity__',
        title: t('catalog.app.activity'),
        category: 'utility',
        kind: 'builtin',
        installed: true,
        preinstalled: true,
        running: nativeApps.activity.open,
        pid: null,
        pinnedInDock: false,
      },
    ],
    [apps, nativeApps.activity.open, t],
  );

  const openNativeDockIds = useMemo(() => {
    const ids = new Set<string>();
    if (nativeApps.activity.open) ids.add('__hi0_activity__');
    return ids;
  }, [nativeApps.activity.open]);

  const dockItems = useMemo(
    () =>
      computeDockApps(dockAppsPool, windows, pinnedDockSet, {
        liveWindowsOnly: waylandReady,
        launchingIds,
        openNativeAppIds: openNativeDockIds,
      }),
    [dockAppsPool, launchingIds, openNativeDockIds, pinnedDockSet, waylandReady, windows],
  );

  const pinnedDockItems = useMemo(() => {
    const pinned = dockItems.filter((item) => isPinnedDockApp(item) || pinnedDockSet.has(item.id));
    const coreOrder = ['chromium', 'foot'];
    return [...pinned].sort((a, b) => {
      const ia = coreOrder.indexOf(a.id);
      const ib = coreOrder.indexOf(b.id);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return 0;
    });
  }, [dockItems, pinnedDockSet]);

  const activeDynamicDockItems = useMemo(
    () => dockItems.filter((item) => !isPinnedDockApp(item) && !pinnedDockSet.has(item.id)),
    [dockItems, pinnedDockSet],
  );

  const [renderedDynamicDock, setRenderedDynamicDock] = useState<
    Array<{ item: GuestAppInfo; exiting: boolean }>
  >([]);
  const dockExitTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const activeMap = new Map(activeDynamicDockItems.map((it) => [it.id, it]));
    setRenderedDynamicDock((prev) => {
      const next: Array<{ item: GuestAppInfo; exiting: boolean }> = [];
      const seen = new Set<string>();

      for (const entry of prev) {
        const live = activeMap.get(entry.item.id);
        if (live) {
          const timer = dockExitTimersRef.current.get(entry.item.id);
          if (timer !== undefined) {
            window.clearTimeout(timer);
            dockExitTimersRef.current.delete(entry.item.id);
          }
          next.push({ item: live, exiting: false });
          seen.add(entry.item.id);
        } else {
          next.push({ item: entry.item, exiting: true });
          seen.add(entry.item.id);
          if (!dockExitTimersRef.current.has(entry.item.id)) {
            const removeId = entry.item.id;
            const timer = window.setTimeout(() => {
              dockExitTimersRef.current.delete(removeId);
              setRenderedDynamicDock((curr) => curr.filter((e) => !(e.item.id === removeId && e.exiting)));
            }, 230);
            dockExitTimersRef.current.set(removeId, timer);
          }
        }
      }

      for (const item of activeDynamicDockItems) {
        if (seen.has(item.id)) continue;
        next.push({ item, exiting: false });
      }
      return next;
    });
  }, [activeDynamicDockItems]);

  useEffect(
    () => () => {
      for (const t of dockExitTimersRef.current.values()) window.clearTimeout(t);
      dockExitTimersRef.current.clear();
    },
    [],
  );

  const openAppContextMenu = useCallback(
    (
      ev: React.MouseEvent | React.KeyboardEvent | null,
      item: GuestAppInfo,
      source: 'launcher' | 'dock',
      anchor?: { x: number; y: number },
      triggerEl?: HTMLElement | null,
    ) => {
      if (controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN') {
        ev?.preventDefault();
        return;
      }
      ev?.preventDefault();
      ev?.stopPropagation();
      const matched = findMatchingWindows(windows, item);
      const nativeId = mapRuntimeIdToNativeApp(item.id);
      const nativeState = nativeId ? nativeApps[nativeId] : null;
      const isNativeOpen = Boolean(nativeId && nativeState?.open);
      const isOpen = matched.length > 0 || isNativeOpen || item.running;
      const isVisible =
        matched.some((w) => !w.minimized) || Boolean(nativeId && nativeState?.open && !nativeState.minimized);
      const isBuiltinPinned = isPinnedDockApp(item);
      const isUserPinned = pinnedDockSet.has(item.id);

      const items: ContextMenuEntry[] = [
        {
          type: 'item',
          id: 'open',
          label: isOpen ? t('menu.app.switchToWindow') : t('common.open'),
          icon: <ExternalLink size={14} aria-hidden="true" />,
          onSelect: () => {
            if (source === 'launcher') {
              setLauncherOpen(false);
            }
            if (nativeId) {
              if (nativeState?.open) {
                focusNativeApp(nativeId);
              } else {
                openNativeApp(nativeId);
              }
            } else if (matched.length > 0) {
              matched[0].raise();
            } else {
              void launchApp(item.id);
            }
          },
        },
      ];

      if (source === 'dock' && isVisible && (matched.length > 0 || isNativeOpen)) {
        items.push({
          type: 'item',
          id: 'minimize',
          label: t('stage.window.minimize'),
          icon: <Minimize2 size={14} aria-hidden="true" />,
          onSelect: () => {
            if (nativeId && isNativeOpen) {
              minimizeNativeApp(nativeId);
            } else if (matched.length > 0) {
              matched[0].minimize();
            }
          },
        });
      }

      if (item.installed && !isBuiltinPinned) {
        items.push({
          type: 'item',
          id: 'pin',
          label: isUserPinned ? t('menu.app.unpinDock') : t('menu.app.pinDock'),
          icon: isUserPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />,
          onSelect: () => togglePinDock(item.id),
        });
      }

      if (matched.length > 0 || isNativeOpen) {
        items.push(
          { type: 'separator', id: 'sep-close' },
          {
            type: 'item',
            id: 'close',
            label: t('menu.app.closeWindow'),
            icon: <X size={14} aria-hidden="true" />,
            tone: 'danger',
            onSelect: () => {
              if (nativeId && isNativeOpen) {
                closeNativeApp(nativeId);
              } else {
                for (const w of matched) w.close();
              }
            },
          },
        );
      }

      if (source === 'launcher' && item.installed && !item.preinstalled && item.kind !== 'builtin') {
        items.push(
          { type: 'separator', id: 'sep-uninstall' },
          {
            type: 'item',
            id: 'uninstall',
            label: t('menu.app.uninstall'),
            icon: <Trash2 size={14} aria-hidden="true" />,
            tone: 'danger',
            disabled: uninstallingAppId === item.id,
            onSelect: () => setConfirmUninstallApp(item),
          },
        );
      }

      const mouseEv = ev && 'clientX' in ev ? ev : null;
      const fallbackEl = triggerEl ?? (ev?.currentTarget instanceof HTMLElement ? ev.currentTarget : null);
      const fallbackRect = fallbackEl?.getBoundingClientRect();
      setContextMenu({
        x: anchor?.x ?? mouseEv?.clientX ?? Math.round(fallbackRect?.left ?? window.innerWidth / 2),
        y: anchor?.y ?? mouseEv?.clientY ?? Math.round(fallbackRect?.top ?? window.innerHeight / 2),
        items,
        triggerEl: fallbackEl,
        ariaLabel: t('dock.itemMenuAria', { title: formatAppTitle(item, locale) }),
      });
    },
    [
      closeNativeApp,
      controlState,
      uninstallingAppId,
      focusNativeApp,
      locale,
      minimizeNativeApp,
      nativeApps,
      openNativeApp,
      pinnedDockSet,
      t,
      togglePinDock,
      windows,
    ],
  );

  const openDesktopContextMenu = useCallback(
    (
      anchor: { x: number; y: number; side?: 'top' | 'bottom'; align?: 'start' | 'end' },
      triggerEl?: HTMLElement | null,
    ) => {
      if (controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN') {
        return;
      }
      setContextMenu({
        x: anchor.x,
        y: anchor.y,
        ...(anchor.side ? { side: anchor.side } : {}),
        ...(anchor.align ? { align: anchor.align } : {}),
        triggerEl: triggerEl ?? null,
        ariaLabel: t('desktop.menu.openAria'),
        items: [
          {
            type: 'item',
            id: 'launch-chromium',
            label: 'Chromium',
            icon: <Globe size={14} aria-hidden="true" />,
            onSelect: () => {
              const browserApp = apps.find((a) => a.id === 'chromium');
              const matched = findMatchingWindows(windows, browserApp ?? 'chromium');
              if (matched.length > 0) matched[0].raise();
              else void launchApp('chromium');
            },
          },
          {
            type: 'item',
            id: 'launch-terminal',
            label: t('catalog.app.terminal'),
            icon: <Terminal size={14} aria-hidden="true" />,
            onSelect: () => {
              const termApp = apps.find((a) => a.id === 'foot');
              const matched = findMatchingWindows(windows, termApp ?? 'foot');
              if (matched.length > 0) matched[0].raise();
              else void launchApp('foot');
            },
          },
          ...(desktopCustom.widgets.length > 0
            ? [
                { type: 'separator' as const, id: 'sep-desktop-pure' },
                {
                  type: 'item' as const,
                  id: 'reset-pure-desktop',
                  label: t('managed.widgets.resetPureDesktop'),
                  icon: <RotateCcw size={14} aria-hidden="true" />,
                  onSelect: () => void desktopCustom.clearWidgets(),
                },
              ]
            : []),
          { type: 'separator', id: 'sep-desktop-refresh' },
          {
            type: 'item',
            id: 'refresh-desktop',
            label: t('common.refresh'),
            icon: <RefreshCw size={14} aria-hidden="true" />,
            onSelect: () => {
              void Promise.all([
                refreshStatus(),
                refreshWallpaper(),
              ]);
            },
          },
          { type: 'separator', id: 'sep-desktop-settings' },
          {
            type: 'item',
            id: 'open-mcp-connect',
            label: t('drawer.connect.title'),
            icon: <Plug size={14} aria-hidden="true" />,
            onSelect: () => openSettingsAt('mcp'),
          },
          {
            type: 'item',
            id: 'open-settings',
            label: t('catalog.app.settings'),
            icon: <Settings size={14} aria-hidden="true" />,
            onSelect: () => setSettingsOpen(true),
          },
        ],
      });
    },
    [
      apps,
      controlState,
      desktopCustom,
      launchApp,
      openSettingsAt,
      refreshStatus,
      refreshWallpaper,
      t,
      windows,
    ],
  );

  const handleDesktopContextMenu = useCallback(
    (ev: React.MouseEvent) => {
      if (controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN') {
        ev.preventDefault();
        return;
      }
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (
        target?.closest(
          '.hi0-window, .hi0-browser-win, .hi0-nwin, .hi0-menubar, .hi0-dock, .hi0-spirit-dock, .hi0-m3-rail, .hi0-workspace-strip-host, .hi0-task-stage-card, .hi0-companion-sheet, .hi0-artlib-window, .hi0-m3-activity-sheet, .hi0-m3-activity-trigger, .hi0-m3-menu, .hi0-edge-sidebar, .hi0-edge-trigger, .hi0-dwidget, .hi0-mb-fullscreen, .hi0-act-fullscreen, .hi0-live-stream, .hi0-launcher, .hi0-ctx-menu, [role="dialog"]',
        )
      ) {
        return;
      }
      ev.preventDefault();
      openDesktopContextMenu({ x: ev.clientX, y: ev.clientY }, target);
    },
    [controlState, openDesktopContextMenu],
  );

  // Guarded global keyboard shortcuts:
  // - Shift+F10 / ContextMenu on desktop surface opens the desktop context menu anchored to focus.
  // - Alt+Shift+D toggles dock visibility in fullscreen mode; Alt+Shift+F exits fullscreen.
  useEffect(() => {
    if (controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN') return;
    const isEditable = (node: EventTarget | null): boolean => {
      if (!(node instanceof HTMLElement)) return false;
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node.isContentEditable && !node.closest('.hi0-stage')) return true;
      if (node.closest('input, textarea, select')) return true;
      return false;
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (isEditable(ev.target) || isEditable(document.activeElement)) return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (active?.closest('[role="dialog"], .hi0-launcher, .hi0-ctx-menu, .hi0-m3-menu')) return;

      if (fullscreenWindow && ev.altKey && ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        if (ev.code === 'KeyD') {
          ev.preventDefault();
          ev.stopPropagation();
          setDockPeek((prev) => {
            const next = !prev;
            if (next) {
              requestAnimationFrame(() => {
                dockNavRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
              });
            }
            return next;
          });
          return;
        }
        if (ev.code === 'KeyF') {
          ev.preventDefault();
          ev.stopPropagation();
          fullscreenWindow.setFullscreen(false);
          return;
        }
      }

      if ((ev.shiftKey && ev.key === 'F10') || ev.key === 'ContextMenu') {
        const targetEl = active ?? (ev.target instanceof HTMLElement ? ev.target : null);
        if (
          targetEl?.closest(
            '.hi0-window, .hi0-browser-win, .hi0-nwin, .hi0-menubar, .hi0-dock, .hi0-spirit-dock, .hi0-m3-rail, .hi0-workspace-strip-host, .hi0-task-stage-card, .hi0-companion-sheet, .hi0-artlib-window, .hi0-m3-activity-sheet, .hi0-m3-activity-trigger, .hi0-m3-menu, .hi0-edge-sidebar, .hi0-edge-trigger, .hi0-dwidget, .hi0-mb-fullscreen, .hi0-act-fullscreen, .hi0-live-stream, .hi0-launcher, .hi0-ctx-menu, [role="dialog"]',
          )
        ) {
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        const bounds =
          targetEl && targetEl !== document.body && targetEl !== document.documentElement
            ? targetEl.getBoundingClientRect()
            : null;
        openDesktopContextMenu(
          bounds
            ? { x: Math.round(bounds.left), y: Math.round(bounds.bottom + 4) }
            : { x: Math.round(window.innerWidth / 2 - 96), y: Math.round(window.innerHeight / 2 - 80) },
          targetEl,
        );
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [controlState, fullscreenWindow, openDesktopContextMenu]);

  const intelligentUiActions = useMemo<Hi0UiHostActionHandlers>(
    () => ({
      onSendPrompt: (prompt) => {
        void managedActions.sendPrompt(prompt);
      },
      onLaunchApp: (rawAppId) => {
        const key = rawAppId.trim().toLowerCase();
        const canonical = key === 'browser' || key === 'web' ? 'chromium' : key === 'terminal' || key === 'shell' ? 'foot' : rawAppId;
        const found = apps.find((a) => a.id === canonical);
        if (found) handleDockAppClick(found);
        else void launchApp(canonical);
      },
      onOpenOutputs: () => {
        setActivityDrawerOpen(false);
        setLauncherOpen(false);
        openNativeApp('activity', ACTIVITY_OUTPUTS_TARGET);
      },
      onOpenWallpapers: () => openSettingsAt('appearance'),
      onOpenSettings: () => setSettingsOpen(true),
      onOpenUrl: (url) => {
        if (hostBrowserOpenRef.current) {
          void hostBrowserOpenRef.current(url);
        } else {
          void handleOpenExternalUrl(url);
        }
      },
      onHoverUrl: (url) => {
        setHoveredStageUrl(url);
      },
    }),
    [apps, handleDockAppClick, handleOpenExternalUrl, launchApp, managedActions, openNativeApp, openSettingsAt, requestOrbStage],
  );

  const filteredLauncherApps = useMemo(() => {
    const base = filterLauncherApps(apps, 'all', searchQuery);
    const q = searchQuery.trim().toLowerCase();
    const systemEntries: GuestAppInfo[] = [];
    const activityTitle = t('catalog.app.activity');
    if (
      !q ||
      activityTitle.toLowerCase().includes(q) ||
      t('desktop.launcher.keywords.activity').toLowerCase().includes(q)
    ) {
      systemEntries.push({
        id: '__hi0_activity__',
        title: activityTitle,
        category: 'utility',
        kind: 'builtin',
        installed: true,
        preinstalled: true,
        running: nativeApps.activity.open || activitySidebarOpen,
        pid: null,
        pinnedInDock: false,
      });
    }
    const settingsTitle = t('catalog.app.settings');
    if (
      !q ||
      settingsTitle.toLowerCase().includes(q) ||
      t('desktop.launcher.keywords.settings').toLowerCase().includes(q)
    ) {
      systemEntries.push({
        id: '__hi0_settings__',
        title: settingsTitle,
        category: 'utility',
        kind: 'builtin',
        installed: true,
        preinstalled: true,
        running: settingsOpen,
        pid: null,
        pinnedInDock: false,
      });
    }
    const pinnedArtifactEntries: GuestAppInfo[] = [];
    for (const art of artifactsList) {
      if (!art.pinned || art.archived) continue;
      if (
        q &&
        !art.title.toLowerCase().includes(q) &&
        !(art.description ?? '').toLowerCase().includes(q)
      ) {
        continue;
      }
      pinnedArtifactEntries.push({
        id: `__hi0_artifact__:${art.id}`,
        title: art.title,
        category: 'utility',
        kind: 'builtin',
        url: buildAuthenticatedArtifactThumbUrl(art) ?? undefined,
        installed: true,
        preinstalled: true,
        running: activeArtifactWorkbench?.artifactId === art.id,
        pid: null,
        pinnedInDock: false,
      });
    }
    return [...pinnedArtifactEntries, ...base, ...systemEntries];
  }, [
    activeArtifactWorkbench,
    activitySidebarOpen,
    apps,
    artifactsList,
    searchQuery,
    settingsOpen,
    nativeApps.activity.open,
    t,
  ]);

  const handleLauncherItemActivate = useCallback(
    (appId: string) => {
      if (controlState === 'AGENT_CONTROL') {
        return;
      }
      if (appId.startsWith('__hi0_artifact__:')) {
        const artId = appId.slice('__hi0_artifact__:'.length).trim();
        if (artId) {
          openArtifactWorkbench(artId);
        }
        return;
      }
      if (appId === '__hi0_activity__') {
        setLauncherOpen(false);
        setSearchQuery('');
        requestOpenActivitySidebar(null);
        return;
      }
      if (appId === '__hi0_settings__') {
        setLauncherOpen(false);
        setSearchQuery('');
        setSettingsOpen(true);
        return;
      }
      void launchApp(appId);
    },
    [controlState, launchApp, openArtifactWorkbench, requestOpenActivitySidebar],
  );

  const handleAbortVoiceBootstrapToOnboarding = useCallback(() => {
    if (onboardingWakeExitTimerRef.current !== null) {
      window.clearTimeout(onboardingWakeExitTimerRef.current);
      onboardingWakeExitTimerRef.current = null;
    }
    spiritOrbDockRef.current?.stopBootstrapVoice();
    setVoiceBootstrapPhase('inactive');
    setVoiceBootstrapRuntime({ ready: false, percent: 0 });
    setOnboardingStepReq((prev) => ({ ...prev, seq: prev.seq + 1, reconfigure: false }));
    setOsOnboardingOpen(true);
    void refreshStatus();
  }, [refreshStatus, setOsOnboardingOpen]);

  // Track real runtime readiness while in Act 1 (`abyss`) via pushed `/ws/control` readiness
  // events (with `/api/system/bootstrap` HTTP polling as fallback when disconnected) so
  // SpiritOrbDock can render the 1px SVG progress arc, strictly gate Act 2 dawn reveal on real
  // `runtimeReady === true` (with 1 auto-retry on transient VM error and zero redundant App
  // re-renders when state is unchanged), and route late WSL2/runtime failures back to
  // Hi0Onboarding recovery UI.
  useEffect(() => {
    if (voiceBootstrapPhase !== 'abyss') return;
    if (waylandReady || voiceBootstrapRuntime.ready) {
      setVoiceBootstrapRuntime((prev) =>
        prev.ready && prev.percent === 100 ? prev : { ready: true, percent: 100 },
      );
      return;
    }
    let cancelled = false;
    let retriedErrorOnce = false;
    const applyBootstrapUpdate = (data: {
      bootstrap: {
        ready?: boolean;
        phase?: string;
        percent?: number;
        needsReboot?: boolean;
        error?: string | null;
      };
    }) => {
      if (cancelled) return;
      if (data.bootstrap.phase === 'error' && !data.bootstrap.needsReboot && !retriedErrorOnce) {
        retriedErrorOnce = true;
        void hubFetch('/api/system/bootstrap/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ forceRetry: true }),
        }).catch(() => null);
        return;
      }
      const outcome = evaluateAbyssBootstrapPoll(data.bootstrap);
      if (outcome.kind === 'recover') {
        cancelled = true;
        handleAbortVoiceBootstrapToOnboarding();
        return;
      }
      setVoiceBootstrapRuntime((prev) =>
        prev.ready === outcome.ready && prev.percent === outcome.percent
          ? prev
          : { ready: outcome.ready, percent: outcome.percent },
      );
    };
    const handleBootstrapPush = (bootstrap: RuntimeBootstrapReadiness) => {
      applyBootstrapUpdate({ bootstrap });
    };
    abyssBootstrapPushHandlerRef.current = handleBootstrapPush;
    if (latestBootstrapReadinessRef.current) {
      handleBootstrapPush(latestBootstrapReadinessRef.current);
    }
    const poll = async () => {
      try {
        const res = await hubFetch('/api/system/bootstrap');
        if (!res.ok || cancelled) return;
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          bootstrap?: {
            ready?: boolean;
            phase?: string;
            percent?: number;
            needsReboot?: boolean;
            error?: string | null;
          };
        } | null;
        if (cancelled || !data?.ok || !data.bootstrap) return;
        applyBootstrapUpdate({ bootstrap: data.bootstrap });
      } catch {
        // Retry next interval
      }
    };
    if (!controlWsOpen || !latestBootstrapReadinessRef.current) {
      void poll();
    }
    const fallbackPollMs = controlWsOpen ? 4_000 : 900;
    const timer = window.setInterval(() => {
      void poll();
    }, fallbackPollMs);
    return () => {
      cancelled = true;
      if (abyssBootstrapPushHandlerRef.current === handleBootstrapPush) {
        abyssBootstrapPushHandlerRef.current = null;
      }
      window.clearInterval(timer);
    };
  }, [
    controlWsOpen,
    handleAbortVoiceBootstrapToOnboarding,
    voiceBootstrapPhase,
    voiceBootstrapRuntime.ready,
    waylandReady,
  ]);

  const handleCompleteVoiceBootstrap = useCallback(() => {
    setVoiceBootstrapPhase('inactive');
    spiritOrbDockRef.current?.completeBootstrap();
    if (waylandReady || voiceBootstrapRuntime.ready) {
      try {
        localStorage.setItem('hi0.onboarding.v1.done', 'true');
      } catch {
        // Ignore storage errors
      }
    }
    if (typeof window !== 'undefined') {
      const cleaned = stripOnboardingQueryParam(window.location.href);
      if (cleaned) {
        try {
          window.history.replaceState(window.history.state, '', cleaned);
        } catch {
          // Ignore history API restrictions
        }
      }
    }
    void hubFetch('/api/space/voice-bootstrap/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ completedAt: new Date().toISOString() }),
    }).catch(() => null);
  }, [voiceBootstrapRuntime.ready, waylandReady]);

  const handleStartVoiceBootstrap = useCallback(
    (opts: { runtimeReady: boolean; silent?: boolean; skipLiveVoice?: boolean }) => {
      const readyNow = Boolean(opts.runtimeReady || waylandReady);
      setVoiceBootstrapRuntime({ ready: readyNow, percent: readyNow ? 100 : 12 });
      setOnboardingStepReq((prev) => ({ ...prev, reconfigure: false }));
      setVoiceBootstrapPhase('abyss');
      // Synchronously start single-orb live voice inside the originating user click stack
      spiritOrbDockRef.current?.startBootstrapVoice({
        silent: Boolean(opts.silent),
        skipLiveVoice: Boolean(opts.skipLiveVoice),
      });
      // Allow Hi0Onboarding's `data-waking="true"` theater-dim dissolve (560ms) to crossfade
      // smoothly into `#05070B` before unmounting, avoiding an abrupt 0ms white-to-black flash.
      if (onboardingWakeExitTimerRef.current !== null) {
        window.clearTimeout(onboardingWakeExitTimerRef.current);
      }
      const prefersReduce =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      onboardingWakeExitTimerRef.current = window.setTimeout(
        () => {
          onboardingWakeExitTimerRef.current = null;
          setOsOnboardingOpen(false);
          setOnboardingDefaultDir(null);
        },
        prefersReduce ? 150 : 560,
      );
      void refreshMcpClients();
      void refreshStatus();
      void managedActions.refreshStatus();
    },
    [managedActions, refreshStatus, setOsOnboardingOpen, waylandReady],
  );

  const handleReplayVoiceBootstrap = useCallback(() => {
    const latestManaged = getManagedAgentShellSnapshot();
    const hasGeminiKey = isManagedProviderConfigured(
      latestManaged.config,
      latestManaged.presets,
      'gemini',
    );
    const skipLiveVoice = Boolean(latestManaged.loaded && !hasGeminiKey);
    setSettingsOpen(false);
    setActivityDrawerOpen(false);
    setLauncherOpen(false);
    setVoiceBootstrapRuntime({ ready: Boolean(waylandReady), percent: waylandReady ? 100 : 12 });
    setVoiceBootstrapPhase('abyss');
    spiritOrbDockRef.current?.startBootstrapVoice({ silent: false, skipLiveVoice });
  }, [waylandReady]);

  const handleLaunchBootstrapMission = useCallback(
    (prompt: string, label: string) => {
      // Run the first try-me mission silently in the background without popping a raw terminal card.
      // Prefer deterministic server-side `bootstrap.launch_mission` over the active Live WS (which
      // dispatches the worker FIRST and then notifies voice), falling back to sendPrompt only if WS is closed.
      silentBackgroundMissionRef.current = true;
      const launchedViaLiveWs =
        spiritOrbDockRef.current?.launchBootstrapMission(prompt, label) ?? false;
      if (!launchedViaLiveWs) {
        void managedActions.sendPrompt(prompt, 'prompt');
      }
      handleCompleteVoiceBootstrap();
    },
    [handleCompleteVoiceBootstrap, managedActions],
  );

  const agentActive = controlState === 'AGENT_CONTROL';
  const agentWorking = agentActive;
  const setupModalOpen = !embedMode && (osOnboardingOpen || onboardingDefaultDir !== null);
  setupModalOpenRef.current = setupModalOpen;

  useEffect(() => {
    if (setupModalOpen || pendingSetupToastsRef.current.length === 0) return;
    const queued = pendingSetupToastsRef.current;
    pendingSetupToastsRef.current = [];
    for (const entry of queued) {
      pushDesktopToast(entry.toast, entry.durationMs);
    }
  }, [setupModalOpen, pushDesktopToast]);
  // Keep the focused dock-free Agent Stage active during AWAITING_HUMAN so human takeover
  // unlocks pointer/keyboard interaction in-place without switching back to classic desktop.
  const agentStageMode =
    (controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN') && !setupModalOpen;

  const activityFullscreenOpen = Boolean(nativeApps.activity?.open && !nativeApps.activity.minimized);
  const managedStageBarVisible =
    !embedMode &&
    !setupModalOpen &&
    !onboardingChecking &&
    !hubOffline &&
    !activityFullscreenOpen &&
    !handoffVisible &&
    !folderApprovalVisible &&
    (!Boolean(fullscreenWindow) || dockPeek);

  const spiritOrbDockVisible =
    managedStageBarVisible ||
    voiceBootstrapPhase !== 'inactive' ||
    (setupModalOpen && onboardingHeroSlot !== null);
  const spiritOrbAboveOverlay = settingsOpen || launcherOpen || Boolean(quickLookPath);
  const voicePillActive = false;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (voicePillActive) {
      document.documentElement.dataset.hi0VoicePill = 'active';
    } else {
      delete document.documentElement.dataset.hi0VoicePill;
    }
    return () => {
      delete document.documentElement.dataset.hi0VoicePill;
    };
  }, [voicePillActive]);

  const liveStreamVisible =
    agentActive &&
    !managedStageBarVisible &&
    Boolean(runningActivityEntry) &&
    (runningActivityEntry?.tool === 'hi0_execute' || runningActivityEntry?.tool === 'shell_exec') &&
    !activityFullscreenOpen &&
    !Boolean(quickLookPath) &&
    !handoffVisible &&
    !folderApprovalVisible;

  const managedLiveTail = useMemo(
    () => extractLiveTailLines(runningActivityEntry, 2),
    [runningActivityEntry?.actionId, runningActivityEntry?.outputTail, runningActivityEntry?.command],
  );

  const managedIsRunning = managedAgent.stageSession?.status === 'running';
  const managedHeartbeat = managedAgent.stageHeartbeat;

  const managedPendingQuestion =
    managedAgent.stageSession?.pendingQuestion ??
    managedAgent.sessions.find((s) => s.pendingQuestion)?.pendingQuestion ??
    null;

  // Window-level Task Card lifecycle: spawns automatically onto the Spatial Canvas strip when a
  // multi-step Worker task runs, stays as a completed summary until dismissed/minimized, and
  // suppresses the redundant black-box thinking pill above the Spirit Orb while visible.
  const [taskWindowState, setTaskWindowState] = useState<{
    runId: string;
    title: string;
    startedAt: number;
    finishedAt: number | null;
    visible: boolean;
    minimized: boolean;
  } | null>(null);
  const prevManagedRunningRef = useRef<boolean>(false);

  const stageSessionMessages =
    managedAgent.stageSession && 'messages' in managedAgent.stageSession
      ? managedAgent.stageSession.messages
      : null;

  const latestManagedUserPrompt = useMemo(() => {
    const msgs = stageSessionMessages ?? [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (m && m.role === 'user' && m.text.trim()) {
        return m.text.replace(/\s+/g, ' ').trim();
      }
    }
    return '';
  }, [stageSessionMessages]);

  useEffect(() => {
    const wasRunning = prevManagedRunningRef.current;
    prevManagedRunningRef.current = managedIsRunning;
    const runningHierarchy = liveHierarchies.find((h) => h.turnStatus === 'running') ?? null;
    if (managedIsRunning && !wasRunning) {
      const now = Date.now();
      const sessionId = managedAgent.stageSession?.id ?? `run_${now.toString(36)}`;
      const sessionTitle =
        latestManagedUserPrompt ||
        runningHierarchy?.turnTitle?.trim() ||
        managedAgent.stageSession?.title?.trim() ||
        runningHierarchy?.traceTitle?.trim() ||
        t('managed.stage.thinking');
      silentBackgroundMissionRef.current = false;
      setTaskWindowState({
        runId: `${sessionId}:${now}`,
        title: sessionTitle,
        startedAt: now,
        finishedAt: null,
        visible: false,
        minimized: true,
      });
    } else if (managedIsRunning && wasRunning) {
      const updatedTitle =
        latestManagedUserPrompt ||
        runningHierarchy?.turnTitle?.trim() ||
        managedAgent.stageSession?.title?.trim() ||
        runningHierarchy?.traceTitle?.trim() ||
        '';
      if (updatedTitle) {
        setTaskWindowState((prev) =>
          prev && prev.title !== updatedTitle ? { ...prev, title: updatedTitle } : prev,
        );
      }
    } else if (!managedIsRunning && wasRunning) {
      const finishedAt = Date.now();
      setTaskWindowState((prev) => (prev ? { ...prev, finishedAt } : prev));
    }
  }, [
    latestManagedUserPrompt,
    liveHierarchies,
    managedAgent.stageSession?.id,
    managedAgent.stageSession?.title,
    managedIsRunning,
    t,
  ]);

  const latestManagedAssistantSummary = useMemo(() => {
    const msgs = stageSessionMessages ?? [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (!m || !m.text.trim()) continue;
      if (m.role === 'user') return null;
      if (m.role === 'assistant') {
        const clean = m.text.replace(/\s+/g, ' ').trim();
        return clean.length > 420 ? `${clean.slice(0, 420).trim()}…` : clean;
      }
    }
    return null;
  }, [stageSessionMessages]);

  const runningManagedSessionIds = useMemo(() => {
    const ids: string[] = [];
    if (managedAgent.stageSession?.status === 'running') {
      ids.push(managedAgent.stageSession.id);
    }
    for (const s of managedAgent.sessions) {
      if (s.status === 'running' && !ids.includes(s.id)) {
        ids.push(s.id);
      }
    }
    return ids;
  }, [managedAgent.sessions, managedAgent.stageSession?.id, managedAgent.stageSession?.status]);

  const activeRunningManagedSessionId = runningManagedSessionIds[0] ?? null;
  const streamingBySessionForSidebar = useManagedRunningSessionsLiveProgress(
    runningManagedSessionIds,
  );
  const activeRunningLiveProgress = activeRunningManagedSessionId
    ? streamingBySessionForSidebar?.[activeRunningManagedSessionId] ?? null
    : null;

  const activityTaskCards = useMemo(
    () =>
      selectActivityTaskCards({
        sessions: managedAgent.sessions,
        sessionDetails: managedAgent.sessionDetails,
        heartbeatsBySession: managedAgent.heartbeatsBySession,
        streamingBySession: streamingBySessionForSidebar,
        liveHierarchies,
        activityEntries,
        outputs: recentOutputs,
        scheduledTasks,
        locale,
        fallbackUntitled: t('activity.managed.untitled'),
        thinkingLabel: t('managed.stage.thinking'),
        completedStepLabel: t('activitySidebar.stepEmpty'),
      }),
    [
      activityEntries,
      liveHierarchies,
      locale,
      managedAgent.heartbeatsBySession,
      managedAgent.sessionDetails,
      managedAgent.sessions,
      recentOutputs,
      scheduledTasks,
      streamingBySessionForSidebar,
      t,
    ],
  );

  // Foreground/Background Spatial Order: ONLY float the ambient desktop pointer on an open desktop;
  // never let a background code/build task invade a foreground browser, Artifact Workbench, or window.
  const hasForegroundSurfaceOpen =
    Boolean(activeArtifactWorkbench) ||
    browserCanvasSummary.stageVisible ||
    browserCanvasSummary.overviewActive ||
    Boolean(quickLookPath) ||
    settingsOpen ||
    launcherOpen ||
    windows.some((w) => !w.minimized);

  const ambientStagePointerHighlight = useMemo<LiveActivityHighlight | null>(() => {
    if (!activeRunningManagedSessionId || hasForegroundSurfaceOpen) return null;
    const runningCard = activityTaskCards.find(
      (card) => card.sessionId === activeRunningManagedSessionId && card.status === 'running',
    );
    const activePhaseTitle =
      runningCard?.hierarchy.phases.find((p) => p.status === 'running')?.title?.trim() ||
      extractLatestThoughtHeading(activeRunningLiveProgress?.thought, locale) ||
      t('managed.stage.thinking');
    return {
      actionId: `ambient-managed-${activeRunningManagedSessionId}`,
      windowKey: 'stage',
      kind: 'move',
      space: 'viewport_logical',
      x: 520,
      y: 430,
      width: 1,
      height: 1,
      userId: 'hi0-agent',
      userDisplayName: 'Hi0',
      summary: activePhaseTitle,
    };
  }, [
    activeRunningLiveProgress?.thought,
    activeRunningManagedSessionId,
    activityTaskCards,
    hasForegroundSurfaceOpen,
    locale,
    t,
  ]);

  const handleAskAboutTask = useCallback(
    (card: ActivityTaskCardItem) => {
      if (typeof window !== 'undefined' && window.innerWidth < 820) {
        setActivitySidebarOpen(false);
      }
      const askPrefix = `${t('activitySidebar.askTaskPromptPrefix', { title: card.title })} `;
      if (card.sessionId) {
        managedActions.reopenStageSession(card.sessionId);
        requestOrbStage('capsule', askPrefix);
      } else {
        void managedActions.createNewSession();
        requestOrbStage('capsule', askPrefix);
      }
    },
    [managedActions, requestOrbStage, t],
  );

  const handleRunScheduledTask = useCallback(
    (item: ActivityScheduledTaskItem) => {
      void managedActions.sendPrompt(item.prompt, 'prompt', { forceNewSession: true });
    },
    [managedActions],
  );

  const handleModifyScheduleInChat = useCallback(
    (item: ActivityScheduledTaskItem) => {
      if (typeof window !== 'undefined' && window.innerWidth < 820) {
        setActivitySidebarOpen(false);
      }
      requestOrbStage(
        'capsule',
        `${t('activitySidebar.modifyScheduleDraft', { title: item.title })} `,
      );
    },
    [requestOrbStage, t],
  );

  const handleDrawerOpenNetworkSettings = useCallback(() => {
    openSettingsAt('network');
  }, [openSettingsAt]);

  const handleAllowBlockedDomain = useCallback(
    async (domain: string) => {
      const ok = await allowBlockedDomain(domain, locale);
      if (!ok) {
        notifyWarning(t('feedback.allowDomainFailed'), domain);
      }
    },
    [locale, notifyWarning, t],
  );

  const handleDismissBlockedDomain = useCallback((domain: string) => {
    dismissBlockedDomain(domain);
  }, []);

  const handleDecideApproval = useCallback(
    async (
      id: string,
      decision: 'approve' | 'deny',
    ): Promise<HubMutationResult<Record<string, unknown>>> => {
      return decideApprovalWithResult(id, decision, t('drawer.needsYou.approvalError'));
    },
    [t],
  );

  const spatialTaskWindowData = useMemo<SpatialTaskWindowData | null>(() => {
    if (embedMode || setupModalOpen || !taskWindowState || !taskWindowState.visible) {
      return null;
    }
    return {
      runId: taskWindowState.runId,
      sessionId: managedAgent.stageSession?.id ?? null,
      title: taskWindowState.title,
      running: managedIsRunning,
      finalSummary: latestManagedAssistantSummary,
      startedAt: taskWindowState.startedAt,
      finishedAt: taskWindowState.finishedAt,
      controlState,
      controlLocked,
      entries: activityEntries,
      liveHierarchies,
      recentOutputs,
      pendingQuestion: managedPendingQuestion,
      onAnswerQuestion: (requestId, answers, action) =>
        managedActions.answerQuestion(
          requestId,
          answers,
          action,
          managedPendingQuestion?.sessionId,
        ),
      takeoverReason,
      pendingApprovals: approvalsState.pendingApprovals,
      decidingApprovalId: approvalsState.decidingApprovalId,
      onDecideApproval: handleDecideApproval,
      blockedNotice,
      blockedEgressDomain: approvalsState.activeBlockedDomain,
      allowingDomain: approvalsState.allowingDomain,
      onAllowDomain: (domain) => void handleAllowBlockedDomain(domain),
      onDismissDomain: handleDismissBlockedDomain,
      onOpenNetworkSettings: handleDrawerOpenNetworkSettings,
      onDismissBlocked: () => setBlockedNotice(null),
      onHandback: handleHandback,
      onUnlockHuman: handleUnlockHuman,
      onStop: () => void managedActions.cancel(),
      onOpenOutput: (path) => void handleOpenWorkspaceOutput(path),
      onMinimize: () => {
        setTaskWindowState((prev) => (prev ? { ...prev, visible: false, minimized: true } : prev));
        setActivityDrawerOpen(true);
      },
      onClose: () => {
        setTaskWindowState((prev) => (prev ? { ...prev, visible: false, minimized: false } : prev));
      },
    };
  }, [
    activityEntries,
    approvalsState.activeBlockedDomain,
    approvalsState.allowingDomain,
    approvalsState.decidingApprovalId,
    approvalsState.pendingApprovals,
    blockedNotice,
    controlLocked,
    controlState,
    embedMode,
    handleAllowBlockedDomain,
    handleDecideApproval,
    handleDismissBlockedDomain,
    handleDrawerOpenNetworkSettings,
    handleHandback,
    handleOpenWorkspaceOutput,
    handleUnlockHuman,
    latestManagedAssistantSummary,
    liveHierarchies,
    managedActions,
    managedAgent.stageSession?.id,
    managedIsRunning,
    managedPendingQuestion,
    recentOutputs,
    setupModalOpen,
    takeoverReason,
    taskWindowState,
  ]);
  const fallbackNeedsYouCount = countNeedsYouDecisions({
    pendingQuestion: managedPendingQuestion,
    awaitingHuman: controlState === 'AWAITING_HUMAN',
    blockedNotice: controlState === 'HUMAN_TAKEOVER' ? blockedNotice : null,
    blockedEgressDomain: approvalsState.activeBlockedDomain,
    pendingApprovals: approvalsState.pendingApprovals,
  });
  const stageNeedsYouCount = islandNeedsYouCount ?? fallbackNeedsYouCount;

  // Retire separate top Dynamic Island special case for external MCP agents — they now appear
  // cleanly on their own Virtual Desktops on the Material Design 3 Navigation Rail (`ext:<client>`).
  const ambientDynamicIslandHidden = !embedMode;

  const openTaskDesktops = useMemo(() => {
    return managedAgent.sessions
      .filter((s) => s.sessionKind !== 'main' && !s.desktopClosedAt && (s.desktopSlot ?? 0) > 0)
      .slice()
      .sort((a, b) => (a.desktopSlot ?? 999) - (b.desktopSlot ?? 999) || a.createdAt - b.createdAt);
  }, [managedAgent.sessions]);

  const mergedExternalDesktops = useMemo<ManagedDesktopDigestItem[]>(() => {
    const byClient = new Map<string, ManagedDesktopDigestItem>();
    for (const item of managedAgent.externalDesktops) {
      const key = item.client || item.sessionId.replace(/^ext:/, '');
      if (key) byClient.set(key, item);
    }
    const now = Date.now();
    for (const c of recentMcpClients) {
      if (!c.name || c.name === 'hi0-builtin') continue;
      if (now - c.lastSeenAt > 15 * 60_000) continue;
      if (!byClient.has(c.name)) {
        const meta = isBuiltinClientId(c.name.toLowerCase())
          ? BUILTIN_AGENT_META[c.name.toLowerCase() as keyof typeof BUILTIN_AGENT_META]
          : null;
        byClient.set(c.name, {
          desktopKind: 'external_agent',
          sessionId: `ext:${c.name}`,
          desktopSlot: null,
          title: meta?.name ?? c.name,
          status:
            runningActivityEntry?.client === c.name ? 'running' : 'idle',
          client: c.name,
          displayName: meta?.name ?? c.name,
          updatedAt: c.lastSeenAt,
        });
      }
    }
    return Array.from(byClient.values());
  }, [managedAgent.externalDesktops, recentMcpClients, runningActivityEntry?.client]);

  const artifactBySessionId = useMemo(() => {
    const map = new Map<string, (typeof artifactsList)[number]>();
    for (const art of artifactsList) {
      if (!art.sessionId || art.archived) continue;
      const prev = map.get(art.sessionId);
      if (!prev || art.updatedAt > prev.updatedAt) {
        map.set(art.sessionId, art);
      }
    }
    return map;
  }, [artifactsList]);

  const artifactTitlesBySessionId = useMemo(() => {
    const map = new Map<string, string>();
    for (const [sid, art] of artifactBySessionId.entries()) {
      if (art.title?.trim()) map.set(sid, art.title.trim());
    }
    return map;
  }, [artifactBySessionId]);

  const artifactSessionIds = useMemo(
    () => new Set<string>(artifactBySessionId.keys()),
    [artifactBySessionId],
  );

  // Persistent Single-Persona IM Session: Voice (bottom orb) and Text (right IM sheet) ALWAYS
  // share the exact same long-lived `main` session — switching virtual desktops never wipes chat history.
  const persistentMainSessionId = useMemo(() => {
    if (managedAgent.mainSessionId) return managedAgent.mainSessionId;
    const explicitMain = managedAgent.sessions.find((s) => s.sessionKind === 'main');
    return explicitMain?.id ?? null;
  }, [managedAgent.mainSessionId, managedAgent.sessions]);

  const companionSession = useMemo(() => {
    if (!persistentMainSessionId) return null;
    return (
      managedAgent.sessionDetails[persistentMainSessionId] ??
      managedAgent.sessions.find((s) => s.id === persistentMainSessionId) ??
      null
    );
  }, [
    persistentMainSessionId,
    managedAgent.sessionDetails,
    managedAgent.sessions,
  ]);

  // Ensure the persistent `main` session detail (full messages) is hydrated whenever the IM panel opens.
  useEffect(() => {
    if (!companionDrawerOpen || !persistentMainSessionId) return;
    if (!managedAgent.sessionDetails[persistentMainSessionId]) {
      managedActions.selectSession(persistentMainSessionId, true);
    }
  }, [
    companionDrawerOpen,
    managedActions,
    managedAgent.sessionDetails,
    persistentMainSessionId,
  ]);

  const activeTaskSession = useMemo(() => {
    if (activeDesktopId === 'home' || activeDesktopId.startsWith('ext:')) return null;
    return (
      managedAgent.sessionDetails[activeDesktopId] ??
      openTaskDesktops.find((s) => s.id === activeDesktopId) ??
      managedAgent.sessions.find((s) => s.id === activeDesktopId) ??
      null
    );
  }, [activeDesktopId, managedAgent.sessionDetails, managedAgent.sessions, openTaskDesktops]);

  const activeTaskStreaming = useManagedSessionStreaming(activeTaskSession?.id ?? null);
  const taskStageStatusVisible =
    !embedMode &&
    voiceBootstrapPhase === 'inactive' &&
    Boolean(activeTaskSession) &&
    (activeTaskSession?.status === 'running' ||
      activeTaskSession?.status === 'waiting_question' ||
      activeTaskSession?.status === 'waiting_human') &&
    !activeArtifactWorkbench &&
    !browserCanvasSummary.stageVisible &&
    !windows.some((w) => !w.minimized) &&
    !quickLookPath &&
    !artifactsLibraryOpen &&
    !settingsOpen &&
    !launcherOpen;
  const activeTaskHeartbeat = activeTaskSession?.id
    ? managedAgent.stageSession?.id === activeTaskSession.id
      ? managedAgent.stageHeartbeat
      : null
    : null;

  const companionStreaming = useManagedSessionStreaming(companionSession?.id ?? null);

  const companionSide: 'left' | 'right' =
    desktopCustom.shellStyle.edge === 'right' ? 'left' : 'right';

  const workspaceStripVisible =
    !embedMode &&
    voiceBootstrapPhase === 'inactive' &&
    !setupModalOpen &&
    !onboardingChecking &&
    (openTaskDesktops.length > 0 || mergedExternalDesktops.length > 0);

  const companionContextLabel = useMemo(() => {
    if (activeDesktopId === 'home') {
      return t('companionDrawer.homeContext' as never);
    }
    if (activeDesktopId.startsWith('ext:')) {
      const client = activeDesktopId.slice('ext:'.length);
      const ext = mergedExternalDesktops.find((e) => e.client === client || e.sessionId === activeDesktopId);
      return t('companionDrawer.externalContext' as never, {
        name: ext?.displayName || ext?.title || client,
      });
    }
    const task = openTaskDesktops.find((s) => s.id === activeDesktopId) ?? activeTaskSession;
    const deliveredTitle = artifactTitlesBySessionId.get(activeDesktopId);
    return t('companionDrawer.desktopContext' as never, {
      title: deliveredTitle || task?.title || t('managed.reopenSessionFallback'),
    });
  }, [activeDesktopId, activeTaskSession, artifactTitlesBySessionId, mergedExternalDesktops, openTaskDesktops, t]);

  const activeContextRunning = useMemo(() => {
    if (activeDesktopId === 'home') {
      return companionSession?.status === 'running';
    }
    if (activeDesktopId.startsWith('ext:')) {
      const client = activeDesktopId.slice('ext:'.length);
      return mergedExternalDesktops.some(
        (e) => (e.client === client || e.sessionId === activeDesktopId) && e.status === 'running',
      );
    }
    return (
      activeTaskSession?.status === 'running' ||
      activeTaskSession?.status === 'waiting_question' ||
      activeTaskSession?.status === 'waiting_human'
    );
  }, [activeDesktopId, activeTaskSession?.status, companionSession?.status, mergedExternalDesktops]);

  const linkedDesktopsById = useMemo(() => {
    const map = new Map<string, LinkedTaskDesktopCardInfo>();
    const translatePhase = t as unknown as (
      key: string,
      params?: Record<string, string | number>,
    ) => string;
    for (const sess of managedAgent.sessions) {
      if (sess.sessionKind === 'main') continue;
      const art = artifactBySessionId.get(sess.id) ?? null;
      const liveStream =
        sess.id === activeTaskSession?.id
          ? activeTaskStreaming
          : (streamingBySessionForSidebar?.[sess.id] ?? null);
      const isRunning =
        sess.status === 'running' ||
        sess.status === 'waiting_question' ||
        sess.status === 'waiting_human';
      map.set(sess.id, {
        sessionId: sess.id,
        desktopSlot: sess.desktopSlot ?? null,
        title: sess.title,
        status: sess.status,
        ...(isRunning
          ? {
              phaseLabel: resolveLiveTaskPhaseLabel(liveStream, null, translatePhase),
              startedAt: liveStream?.startedAt ?? sess.updatedAt,
            }
          : {}),
        artifactId: art?.id ?? null,
        artifactTitle: art?.title ?? null,
        artifactPreviewUrl: art?.previewUrl ?? null,
      });
    }
    return map;
  }, [
    activeTaskSession?.id,
    activeTaskStreaming,
    artifactBySessionId,
    managedAgent.sessions,
    streamingBySessionForSidebar,
    t,
  ]);

  const runningUnlinkedDesktops = useMemo<LinkedTaskDesktopCardInfo[]>(() => {
    const mainMessages =
      companionSession && 'messages' in companionSession && Array.isArray(companionSession.messages)
        ? companionSession.messages
        : [];
    const referencedIds = new Set<string>();
    for (const m of mainMessages) {
      if (m.linkedSessionId) referencedIds.add(m.linkedSessionId);
    }
    const list: LinkedTaskDesktopCardInfo[] = [];
    for (const sess of openTaskDesktops) {
      const isRunning =
        sess.status === 'running' ||
        sess.status === 'waiting_question' ||
        sess.status === 'waiting_human';
      if (!isRunning || referencedIds.has(sess.id)) continue;
      const info = linkedDesktopsById.get(sess.id);
      if (info) list.push(info);
    }
    return list;
  }, [companionSession, linkedDesktopsById, openTaskDesktops]);

  // Guaranteed Deliverables-First Auto-Open fallback:
  // 1) When the active Task Desktop transitions from running -> idle, refresh Artifacts immediately.
  // 2) Whenever the active Task Desktop has a linked Artifact (not manually toggled to raw stage)
  //    whose latest version hasn't been auto-opened yet, open it on stage reliably even if a WS broadcast dropped.
  useEffect(() => {
    const curId = activeTaskSession?.id ?? null;
    const curStatus = activeTaskSession?.status ?? null;
    const prev = prevActiveTaskStatusRef.current;
    prevActiveTaskStatusRef.current = { id: curId, status: curStatus };

    if (
      curId &&
      prev.id === curId &&
      (prev.status === 'running' || prev.status === 'waiting_question' || prev.status === 'waiting_human') &&
      curStatus === 'idle'
    ) {
      notifyArtifactsChanged();
    }
  }, [activeTaskSession?.id, activeTaskSession?.status]);

  useEffect(() => {
    if (embedMode) return;
    if (activeDesktopId === 'home' || activeDesktopId.startsWith('ext:')) return;
    if (desktopViewMode === 'stage') return;
    const art = artifactBySessionId.get(activeDesktopId);
    if (!art) return;
    const versionKey = `${art.id}:v${art.latestVersion}`;
    if (autoOpenedArtifactVersionKeysRef.current.has(versionKey)) return;
    const fg = foregroundFocusRef.current;
    const busyElsewhere =
      fg.settingsOpen ||
      fg.launcherOpen ||
      fg.quickLookOpen ||
      (Boolean(fg.activeArtifactId) && fg.activeArtifactId !== art.id);
    if (busyElsewhere) return;
    autoOpenedArtifactVersionKeysRef.current.add(versionKey);
    openArtifactWorkbench(art.id, {
      title: art.title,
      previewUrl: art.previewUrl,
    });
  }, [activeDesktopId, artifactBySessionId, desktopViewMode, embedMode, openArtifactWorkbench]);

  const activeDesktopHighlight = useMemo<LiveActivityHighlight | null>(() => {
    if (activeDesktopId === 'home') return null;
    const direct = highlightsByDesktop[activeDesktopId];
    if (direct) return direct;
    const shared = highlightsByDesktop['__shared__'];
    if (shared && !activeDesktopId.startsWith('ext:')) {
      return shared;
    }
    return null;
  }, [activeDesktopId, highlightsByDesktop]);

  useEffect(() => {
    if (embedMode) return;
    const ownerKey =
      activeDesktopId === 'home'
        ? 'home'
        : activeDesktopId.startsWith('ext:')
          ? `client:${activeDesktopId.slice('ext:'.length)}`
          : `session:${activeDesktopId}`;
    void syncHostBrowserViewerFocus(ownerKey);
  }, [activeDesktopId, embedMode]);

  const handleSelectDesktop = useCallback(
    (desktopId: 'home' | string) => {
      setArtifactsLibraryOpen(false);
      setActiveDesktopId(desktopId);
      setDesktopViewMode('artifact');
      if (desktopId === 'home') {
        setActiveArtifactWorkbench(null);
        return;
      }
      if (desktopId.startsWith('ext:')) {
        setActiveArtifactWorkbench(null);
        return;
      }
      managedActions.selectSession(desktopId, true);
      const sess = managedAgent.sessions.find((s) => s.id === desktopId);
      const linkedArtifact = artifactBySessionId.get(desktopId);
      if (linkedArtifact && sess?.status !== 'running') {
        openArtifactWorkbench(linkedArtifact.id, {
          title: linkedArtifact.title,
          previewUrl: linkedArtifact.previewUrl,
        });
      } else {
        setActiveArtifactWorkbench(null);
      }
    },
    [artifactBySessionId, managedActions, managedAgent.sessions, openArtifactWorkbench],
  );

  const handleCloseTaskDesktop = useCallback(
    (sessionId: string) => {
      void managedActions.closeDesktop(sessionId);
      if (activeDesktopId === sessionId) {
        setActiveDesktopId('home');
        setActiveArtifactWorkbench(null);
      }
    },
    [activeDesktopId, managedActions],
  );

  const handleOpenArtifactFromLibrary = useCallback(
    (art: (typeof artifactsList)[number]) => {
      if (art.sessionId) {
        void managedActions.reopenDesktop(art.sessionId);
        setActiveDesktopId(art.sessionId);
        setDesktopViewMode('artifact');
      }
      openArtifactWorkbench(art.id, {
        title: art.title,
        previewUrl: art.previewUrl,
      });
    },
    [managedActions, openArtifactWorkbench],
  );

  useEffect(() => {
    if (embedMode || setupModalOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (!(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
      const key = ev.key.toLowerCase();
      if (key === 'l' && !ev.shiftKey) {
        ev.preventDefault();
        setArtifactsLibraryOpen((prev) => !prev);
        return;
      }
      if (key === '\\' && !ev.shiftKey) {
        ev.preventDefault();
        setCompanionDrawerOpen((prev) => {
          const next = !prev;
          if (next) setImFocusInputSeq((n) => n + 1);
          return next;
        });
        return;
      }
      if (key === '0' && !ev.shiftKey) {
        ev.preventDefault();
        handleSelectDesktop('home');
        return;
      }
      if (/^[1-9]$/.test(key) && !ev.shiftKey) {
        const slotNum = Number(key);
        const match =
          openTaskDesktops.find((s) => s.desktopSlot === slotNum) ?? openTaskDesktops[slotNum - 1];
        if (match) {
          ev.preventDefault();
          handleSelectDesktop(match.id);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [embedMode, handleSelectDesktop, openTaskDesktops, setupModalOpen]);

  const { announce } = useLiveAnnouncer();
  const fallbackActivityPillVisible =
    !ambientDynamicIslandHidden &&
    !handoffVisible &&
    !folderApprovalVisible &&
    !liveStreamVisible &&
    Boolean(agentActivity) &&
    !hasActivityEntries;
  const fallbackActivitySummary =
    fallbackActivityPillVisible && agentActivity
      ? formatActivitySummary(agentActivity, locale)
      : null;
  const lastFallbackActivityRef = useRef<string | null>(null);
  useEffect(() => {
    if (!fallbackActivitySummary) {
      lastFallbackActivityRef.current = null;
      return;
    }
    if (lastFallbackActivityRef.current === fallbackActivitySummary) return;
    lastFallbackActivityRef.current = fallbackActivitySummary;
    announce(fallbackActivitySummary, {
      politeness: 'polite',
      dedupeKey: 'stage-fallback-activity',
      throttleMs: 1200,
    });
  }, [announce, fallbackActivitySummary]);
  const topBannerVisible =
    handoffVisible ||
    folderApprovalVisible ||
    !ambientDynamicIslandHidden ||
    activityDrawerOpen ||
    stageNeedsYouCount > 0 ||
    controlState === 'PAUSED' ||
    (controlState === 'HUMAN_TAKEOVER' && controlLocked) ||
    toasts.length > 0;

  const fsExitZoneVisible = shouldShowFullscreenExitZone({
    hasFullscreenWindow: Boolean(fullscreenWindow),
    settingsOpen,
    launcherOpen,
    quickLookOpen: Boolean(quickLookPath),
    activityOpen: activityFullscreenOpen,
    handoffVisible,
    folderApprovalVisible,
    setupModalOpen,
    confirmUninstallOpen: confirmUninstallApp !== null,
  });

  useEffect(() => {
    if (!fsExitZoneVisible) {
      setFsBarPeek(false);
    }
  }, [fsExitZoneVisible]);

  const toastTopOffset: DesktopToastOffset = (() => {
    if (
      settingsOpen ||
      launcherOpen ||
      Boolean(quickLookPath) ||
      activityFullscreenOpen ||
      confirmUninstallApp !== null
    ) {
      return 'none';
    }
    if (handoffVisible || folderApprovalVisible) {
      return 'handoff';
    }
    const islandVisible =
      !fullscreenWindow &&
      !setupModalOpen &&
      (!ambientDynamicIslandHidden ||
        activityDrawerOpen ||
        stageNeedsYouCount > 0 ||
        Boolean(blockedNotice) ||
        controlState === 'PAUSED' ||
        (controlState === 'HUMAN_TAKEOVER' && controlLocked));
    return islandVisible ? 'island' : 'none';
  })();

  const shownWallpaper = useWallpaper((s) => s.shown);
  const wallpaperAmbientAccent = useMemo(
    () => resolveWallpaperAmbientAccent(shownWallpaper, theme),
    [shownWallpaper, theme],
  );

  const activeAgentIdentity = useMemo(() => {
    if (!agentActive) return null;
    const label =
      latestActivityEntry?.userDisplayName?.trim() ||
      latestActivityEntry?.client?.trim() ||
      '';
    const rawColor = latestActivityEntry?.userColor || actionHighlight?.userColor || '';
    const isMutedGrey = rawColor.toLowerCase() === '#64748b';
    const color =
      rawColor && !isMutedGrey
        ? rawColor
        : wallpaperAmbientAccent;
    const actionSummary =
      (runningActivityEntry ? formatActivitySummary(runningActivityEntry, locale) : '') ||
      formatActivitySummary(agentActivity, locale) ||
      undefined;
    return {
      label,
      color,
      actionSummary,
      working: agentWorking,
    };
  }, [agentActive, latestActivityEntry, runningActivityEntry, actionHighlight?.userColor, agentActivity, agentWorking, wallpaperAmbientAccent, locale]);

  const handleRetryOffline = useCallback(async () => {
    if (retryingOffline) return;
    setRetryingOffline(true);
    try {
      const res = await hubFetch('/api/health', { cache: 'no-store', timeoutMs: 3_000 });
      if (res.ok) {
        hubOfflineRef.current = false;
        setHubOffline(false);
        void refreshStatus();
        void refreshWallpaper();
      }
    } catch {
      // Hub still offline
    } finally {
      setRetryingOffline(false);
    }
  }, [retryingOffline, refreshStatus, refreshWallpaper]);

  const shellViewTitle = hubOffline
    ? t('hub.offline.title')
    : setupModalOpen
      ? t('shell.title.onboarding')
      : settingsOpen
        ? t('catalog.app.settings')
        : launcherOpen
          ? t('dock.launchpad')
          : focusedNativeApp === 'activity'
            ? t('catalog.app.activity')
            : t('shell.title.desktop');
  useDocumentTitle(shellViewTitle);

  const asyncHandlersRef = useRef({
    handleRetryBootstrapFromStage,
    handleChangeSpaceDir,
    handleOpenExternalUrl,
    handleOpenWorkspaceOutput,
    handleOpenSpaceFinder,
  });
  asyncHandlersRef.current = {
    handleRetryBootstrapFromStage,
    handleChangeSpaceDir,
    handleOpenExternalUrl,
    handleOpenWorkspaceOutput,
    handleOpenSpaceFinder,
  };

  const handleStageRetryBootstrap = useCallback(() => {
    void asyncHandlersRef.current.handleRetryBootstrapFromStage();
  }, []);

  const handleStageChooseSpaceFolder = useCallback(() => {
    if (typeof window.hi0Native?.pickFolder === 'function') {
      void asyncHandlersRef.current.handleChangeSpaceDir();
    } else {
      setSettingsRequestedRoute((prev) => ({ route: 'general', seq: (prev?.seq ?? 0) + 1 }));
      setSettingsOpen(true);
      void asyncHandlersRef.current.handleChangeSpaceDir();
    }
  }, []);

  const handleStageOpenExternalUrl = useCallback((url: string) => {
    void asyncHandlersRef.current.handleOpenExternalUrl(url);
  }, []);

  const handleStageWaylandWindowFocus = useCallback(() => {
    setFocusedNativeApp(null);
  }, []);

  const handleStageWlandReady = useCallback((wl: Wland | null) => {
    wlandRef.current = wl;
  }, []);

  const handleStageHostBrowserOpenReady = useCallback(
    (openHostBrowser: ((url?: string) => Promise<boolean>) | null) => {
      hostBrowserOpenRef.current = openHostBrowser;
    },
    [],
  );

  const handleStageWindowsChange = useCallback(
    (list: WindowEntry[]) => {
      setWindows((prev) => (shallowEqualWindows(prev, list) ? prev : list));
      if (list.length < prevWindowCountRef.current) {
        if (closeRefreshTimerRef.current !== null) {
          window.clearTimeout(closeRefreshTimerRef.current);
        }
        closeRefreshTimerRef.current = window.setTimeout(() => {
          closeRefreshTimerRef.current = null;
          void refreshStatus();
        }, 350);
      }
      prevWindowCountRef.current = list.length;
    },
    [refreshStatus],
  );

  const handleDrawerAgentChanged = useCallback(() => {
    void refreshMcpClients();
  }, []);

  const handleDrawerDismissBlocked = useCallback(() => {
    setBlockedNotice(null);
  }, []);

  const handleDrawerOpenOutput = useCallback((path: string) => {
    void asyncHandlersRef.current.handleOpenWorkspaceOutput(path);
  }, []);

  const handleDrawerExpandWindow = useCallback(() => {
    requestOpenActivitySidebar(null);
  }, [requestOpenActivitySidebar]);

  const handleStreamOpenActivity = useCallback(() => {
    requestOpenActivitySidebar(null);
  }, [requestOpenActivitySidebar]);

  const handleNativeOpenQuickLook = useCallback(
    (
      relPath: string,
      siblings?: LiveWorkspaceOutput[],
      originRect?: QuickLookOriginRect | null,
    ) => {
      openQuickLook(relPath, siblings, originRect);
    },
    [openQuickLook],
  );

  const handleNativeOpenHostFileManager = useCallback(() => {
    void asyncHandlersRef.current.handleOpenSpaceFinder();
  }, []);

  const handleNativeOpenAgentSettings = useCallback(() => {
    openSettingsAt('agent');
  }, [openSettingsAt]);

  const handleQuickLookClose = useCallback(() => {
    quickLookAutoOpenedRef.current = false;
    setQuickLookPath(null);
    setQuickLookSiblings(null);
    setQuickLookOriginRect(null);
  }, []);

  const handleQuickLookSelectPath = useCallback((rel: string) => {
    quickLookAutoOpenedRef.current = false;
    setQuickLookOriginRect(null);
    setQuickLookPath(rel);
  }, []);

  if (hubOffline) {
    return (
      <>
        <a
          href="#hi0-main-content"
          className="hi0-skip-link"
          onClick={() => document.getElementById('hi0-main-content')?.focus()}
        >
          {t('shell.skipToMain')}
        </a>
        <ShellWindowChrome windowsShell={windowsShell} showDragStrip />
        <main id="hi0-main-content" className="hi0-hub-offline" tabIndex={-1}>
          <div className="hi0-hub-offline__card" role="status" aria-live="polite">
            <h1 className="hi0-hub-offline__label">{t('hub.offline.title')}</h1>
            <p className="hi0-hub-offline__hint">{t('hub.offline.hint')}</p>
            <button
              type="button"
              className="hi0-hub-offline__retry"
              disabled={retryingOffline}
              onClick={() => void handleRetryOffline()}
            >
              <RefreshCw size={13.5} className={retryingOffline ? 'hi0-spin' : undefined} aria-hidden="true" />
              <span>{t('stage.status.retry')}</span>
            </button>
          </div>
        </main>
      </>
    );
  }

  return (
    <IntelligentUiActionProvider handlers={intelligentUiActions}>
    <div
      className="hi0-desktop-root"
      data-shell-edge={desktopCustom.shellStyle.edge}
      data-shell-form={desktopCustom.shellStyle.form}
      data-agent-active={agentActive}
      data-agent-stage={agentStageMode}
      data-agent-working={agentWorking}
      data-activity-sidebar-open={activitySidebarOpen && !embedMode ? 'true' : undefined}
      data-fullscreen={Boolean(fullscreenWindow)}
      data-spatial-overview={browserCanvasSummary.overviewActive ? 'true' : undefined}
      data-windows-foreground={
        !setupModalOpen &&
        !onboardingChecking &&
        (((embedMode || activeDesktopId !== 'home') &&
          (browserCanvasSummary.stageVisible || windows.some((w) => !w.minimized))) ||
          Boolean(nativeApps.activity.open && !nativeApps.activity.minimized))
          ? 'true'
          : undefined
      }
      data-revealing={desktopRevealing ? 'true' : undefined}
      style={
        {
          '--hi0-wallpaper-accent': wallpaperAmbientAccent,
          '--hi0-agent-accent': activeAgentIdentity?.color ?? wallpaperAmbientAccent,
        } as React.CSSProperties
      }
      onContextMenu={handleDesktopContextMenu}
    >
      {!setupModalOpen ? (
        <a
          href="#hi0-main-content"
          className="hi0-skip-link"
          onClick={() => document.getElementById('hi0-main-content')?.focus()}
        >
          {t('shell.skipToMain')}
        </a>
      ) : null}

      {/* Layer 0: Local Atmospheric Wallpaper */}
      <WallpaperLayer theme={theme} overviewActive={browserCanvasSummary.overviewActive} />
      <div className="hi0-wallpaper-scrim" aria-hidden="true" />

      <div
        id={setupModalOpen ? undefined : 'hi0-main-content'}
        role={setupModalOpen ? undefined : 'main'}
        className="hi0-desktop-main"
        aria-label={setupModalOpen ? undefined : 'Hi0 Computer workspace'}
        tabIndex={setupModalOpen ? undefined : -1}
        aria-hidden={setupModalOpen || undefined}
        inert={setupModalOpen ? true : undefined}
      >
        {!setupModalOpen ? (
          <VisuallyHidden as="h1">{t('shell.desktopHeading')}</VisuallyHidden>
        ) : null}
        {!setupModalOpen && voiceBootstrapPhase !== 'abyss' ? <WallpaperCredit /> : null}

        {/* Layer 0.5: Hi0 Material Design 3 Navigation Rail, Companion Sheet & Artifacts Library */}
        {!embedMode && !setupModalOpen && !onboardingChecking ? (
          <>
            {!embedMode && voiceBootstrapPhase === 'inactive' ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <Hi0WorkspaceStrip
                  visible={workspaceStripVisible}
                  companionOpen={companionDrawerOpen}
                  companionSide={companionSide}
                  activeDesktopId={activeDesktopId}
                  taskDesktops={openTaskDesktops}
                  externalDesktops={mergedExternalDesktops}
                  artifactSessionIds={artifactSessionIds}
                  artifactTitlesBySessionId={artifactTitlesBySessionId}
                  onSelectDesktop={handleSelectDesktop}
                  onCloseTaskDesktop={handleCloseTaskDesktop}
                />
              </Suspense>
            ) : null}

            {!embedMode && voiceBootstrapPhase === 'inactive' ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <Hi0TaskStageStatus
                  visible={taskStageStatusVisible}
                  companionOpen={companionDrawerOpen}
                  companionSide={companionSide}
                  session={activeTaskSession}
                  streaming={activeTaskStreaming}
                  heartbeat={activeTaskHeartbeat}
                  onCancel={(sid) => void managedActions.cancel(sid)}
                />
              </Suspense>
            ) : null}

            {!embedMode && voiceBootstrapPhase === 'inactive' ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <Hi0ShellRail
                  visible={!setupModalOpen && !onboardingChecking}
                  receded={
                    browserCanvasSummary.overviewActive ||
                    activityFullscreenOpen ||
                    launcherOpen ||
                    Boolean(fullscreenWindow)
                  }
                  shellStyle={desktopCustom.shellStyle}
                  artifactsLibraryOpen={artifactsLibraryOpen}
                  filesOpen={activityFullscreenOpen}
                  launchpadOpen={launcherOpen}
                  settingsOpen={settingsOpen}
                  onToggleArtifactsLibrary={() => setArtifactsLibraryOpen((v) => !v)}
                  onOpenFiles={() => {
                    markOutputsSeen();
                    openNativeApp('activity', ACTIVITY_OUTPUTS_TARGET);
                  }}
                  onToggleLaunchpad={() => {
                    setActivityDrawerOpen(false);
                    setLauncherOpen((v) => !v);
                  }}
                  onOpenControlCenter={() => setSettingsOpen((v) => !v)}
                />
              </Suspense>
            ) : null}

            {activitySidebarOpen ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <ActivitySidebar
                  visible={activitySidebarOpen}
                  receded={
                    voiceBootstrapPhase === 'abyss' ||
                    browserCanvasSummary.overviewActive ||
                    activityFullscreenOpen ||
                    launcherOpen ||
                    Boolean(fullscreenWindow)
                  }
                  open={activitySidebarOpen}
                  onOpenChange={setActivitySidebarOpen}
                  requestedFocus={activityRequestedFocus}
                  cards={activityTaskCards}
                  scheduledTasks={scheduledTasks}
                  sessionDetails={managedAgent.sessionDetails}
                  controlState={controlState}
                  controlLocked={controlLocked}
                  takeoverReason={takeoverReason}
                  blockedNotice={blockedNotice}
                  onDismissBlocked={handleDrawerDismissBlocked}
                  onHandback={handleHandback}
                  onUnlockHuman={handleUnlockHuman}
                  onAnswerQuestion={(requestId, answers, action, sessionId) =>
                    managedActions.answerQuestion(
                      requestId,
                      answers,
                      action,
                      sessionId ?? managedPendingQuestion?.sessionId,
                    )
                  }
                  onAskAboutTask={handleAskAboutTask}
                  onStopTask={(sessionId) => void managedActions.cancel(sessionId)}
                  onRunScheduledTask={handleRunScheduledTask}
                  onModifyScheduleInChat={handleModifyScheduleInChat}
                  onOpenOutputItem={(relPath, siblings, originRect) => {
                    markOutputsSeen();
                    openQuickLook(relPath, siblings, originRect);
                  }}
                />
              </Suspense>
            ) : null}

            {artifactsLibraryOpen ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <ArtifactsLibraryWindow
                  open={artifactsLibraryOpen}
                  artifacts={artifactsList}
                  onClose={() => setArtifactsLibraryOpen(false)}
                  onOpenArtifact={handleOpenArtifactFromLibrary}
                />
              </Suspense>
            ) : null}

            {!embedMode &&
            voiceBootstrapPhase === 'inactive' &&
            !setupModalOpen &&
            !onboardingChecking &&
            !companionDrawerOpen ? (
              <ChromeButton
                className="hi0-companion-handle"
                data-companion-handle="true"
                aria-label={t('companionDrawer.handleAria' as never)}
                aria-expanded={false}
                onMouseEnter={() => void loadRightCompanionDrawerModule()}
                onClick={() => openTextVenue()}
              >
                <span className="hi0-companion-handle__pill" aria-hidden="true" />
              </ChromeButton>
            ) : null}

            {companionDrawerOpen ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <RightCompanionDrawer
                  visible={!embedMode && voiceBootstrapPhase === 'inactive'}
                  open={companionDrawerOpen}
                  hideHandle
                  shellEdge={desktopCustom.shellStyle.edge}
                  contextLabel={companionContextLabel}
                  activeDesktopId={activeDesktopId}
                  activeContextRunning={activeContextRunning}
                  focusInputSeq={imFocusInputSeq}
                  prefillDraft={imPrefillDraft}
                  configured={managedAgent.configured}
                  session={companionSession}
                  streaming={companionStreaming}
                  linkedDesktopsById={linkedDesktopsById}
                  runningUnlinkedDesktops={runningUnlinkedDesktops}
                  sending={managedAgent.sending}
                  lastError={managedAgent.lastError}
                  onOpenChange={setCompanionDrawerOpen}
                  onOpenLinkedDesktop={(sid) => {
                    const isOpen = openTaskDesktops.some((d) => d.id === sid);
                    if (!isOpen) {
                      void managedActions.reopenDesktop(sid);
                    }
                    handleSelectDesktop(sid);
                  }}
                  onOpenLinkedArtifact={(artifactId, meta) => {
                    openArtifactWorkbench(artifactId, meta);
                  }}
                  onCancelLinkedSession={(sid) => void managedActions.cancel(sid)}
                  onCreateSession={() => managedActions.createNewSession()}
                  onDeleteSession={(sid) => managedActions.deleteSession(sid)}
                  onOpenOutput={(relPath, siblings, originRect) => {
                    markOutputsSeen();
                    openQuickLook(relPath, siblings, originRect);
                  }}
                  onSendPrompt={async (text, mode, _sid, images) => {
                    const targetDesktop =
                      activeDesktopId !== 'home' &&
                      !activeDesktopId.startsWith('ext:') &&
                      openTaskDesktops.some((d) => d.id === activeDesktopId)
                        ? activeDesktopId
                        : null;
                    const res = await managedActions.interactWithHi0(text, {
                      activeSessionId: targetDesktop,
                      channel: 'drawer',
                      mode,
                      images,
                    });
                    if (res?.createdDesktop) {
                      setActiveDesktopId(res.desktopSessionId);
                      setDesktopViewMode('artifact');
                      setActiveArtifactWorkbench(null);
                    }
                    return res?.session ?? null;
                  }}
                  onSteer={(text, sid) => {
                    const targetId =
                      activeTaskSession &&
                      (activeTaskSession.status === 'running' ||
                        activeTaskSession.status === 'waiting_question' ||
                        activeTaskSession.status === 'waiting_human')
                        ? activeTaskSession.id
                        : (sid ?? companionSession?.id);
                    return managedActions.steer(text, targetId);
                  }}
                  onCancel={(sid) => {
                    const targetId =
                      sid ??
                      (activeTaskSession &&
                      (activeTaskSession.status === 'running' ||
                        activeTaskSession.status === 'waiting_question' ||
                        activeTaskSession.status === 'waiting_human')
                        ? activeTaskSession.id
                        : companionSession?.id);
                    return managedActions.cancel(targetId);
                  }}
                  onAnswerQuestion={(requestId, answers, action, sid) =>
                    managedActions.answerQuestion(
                      requestId,
                      answers,
                      action,
                      sid ?? companionSession?.id,
                    )
                  }
                  onUpdateBudget={(sid, budget) => managedActions.updateSessionBudget(sid, budget)}
                  onOpenAgentSettings={() =>
                    managedAgent.configured ? openSettingsAt('agent') : openOnboardingSetup('login')
                  }
                />
              </Suspense>
            ) : null}

            {!browserCanvasSummary.stageVisible &&
            browserCanvasSummary.stageItems.length > 0 &&
            voiceBootstrapPhase !== 'abyss' ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <DesktopWindowsCard
                  visible
                  receded={
                    activityFullscreenOpen ||
                    launcherOpen ||
                    Boolean(fullscreenWindow)
                  }
                  items={browserCanvasSummary.stageItems}
                  onRestoreItem={(item) => browserCanvasSummary.restoreStageItem(item)}
                  onCloseItem={(item) => browserCanvasSummary.closeStageItem(item)}
                />
              </Suspense>
            ) : null}

            {desktopCustom.widgets.length > 0 ? (
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <DesktopWidgetLayer
                  widgets={desktopCustom.widgets}
                  receded={
                    browserCanvasSummary.stageVisible ||
                    browserCanvasSummary.overviewActive ||
                    activityFullscreenOpen ||
                    launcherOpen ||
                    Boolean(fullscreenWindow) ||
                    windows.some((w) => !w.minimized && w.maximized)
                  }
                  waylandReady={waylandReady}
                  openWindowCount={windows.filter((w) => !w.minimized).length}
                  outputsCount={recentOutputs.filter((o) => !o.isDirectory).length}
                  onRemoveWidget={(id) => void desktopCustom.removeWidget(id)}
                  onMoveWidgetSlot={(id, slot) => void desktopCustom.moveWidgetSlot(id, slot)}
                  onClearWidgets={() => void desktopCustom.clearWidgets()}
                  onSendPrompt={(prompt) => {
                    void managedActions.sendPrompt(prompt);
                  }}
                  onLaunchBrowser={() => {
                    const browserApp = apps.find((a) => a.id === 'chromium');
                    if (browserApp) handleDockAppClick(browserApp);
                    else void launchApp('chromium');
                  }}
                  onLaunchTerminal={() => {
                    const termApp = apps.find((a) => a.id === 'foot');
                    if (termApp) handleDockAppClick(termApp);
                    else void launchApp('foot');
                  }}
                  onOpenOutputs={() => {
                    setActivityDrawerOpen(false);
                    setLauncherOpen(false);
                    openNativeApp('activity', ACTIVITY_OUTPUTS_TARGET);
                  }}
                  onOpenWallpapers={() => openSettingsAt('appearance')}
                  onOpenSettings={() => setSettingsOpen(true)}
                  onOpenAllApps={() => setLauncherOpen(true)}
                  onLaunchAppById={(appId) => {
                    const found = apps.find((a) => a.id === appId);
                    if (found) handleDockAppClick(found);
                    else void launchApp(appId);
                  }}
                  onOpenUrl={(url) => {
                    if (hostBrowserOpenRef.current) {
                      void hostBrowserOpenRef.current(url);
                    } else {
                      void handleOpenExternalUrl(url);
                    }
                  }}
                  onOpenArtifact={(artifactId, title, previewUrl) => {
                    openArtifactWorkbench(artifactId, { title, previewUrl });
                  }}
                />
              </Suspense>
            ) : null}
          </>
        ) : null}

      {/* Layer 1: Live Transparent Rootless Wayland Workspace */}
      <WlandStage
        waylandReady={waylandReady}
        vmLifecycleState={hubStatus.vmLifecycleState}
        systemWaking={
          !setupModalOpen &&
          isWaylandSystemWaking({
            statusLoaded: hubStatus.loaded,
            vmRunning: hubStatus.vmRunning,
            waylandReady: hubStatus.waylandReady,
            bootstrapPhase: hubStatus.bootstrapPhase,
          })
        }
        controlState={controlState}
        clientId={consoleClientId}
        bootstrapIssue={bootstrapIssue}
        retryingBootstrap={retryingBootstrap}
        onRetryBootstrap={handleStageRetryBootstrap}
        onChooseSpaceFolder={handleStageChooseSpaceFolder}
        onOpenExternalUrl={handleStageOpenExternalUrl}
        apps={apps}
        agentIdentity={activeAgentIdentity}
        actionHighlight={
          embedMode
            ? (actionHighlight ?? ambientStagePointerHighlight)
            : taskStageStatusVisible
              ? null
              : (activeDesktopHighlight ??
                  (activeDesktopId !== 'home' ? ambientStagePointerHighlight : null))
        }
        activeDesktopId={embedMode ? undefined : activeDesktopId}
        companionOpen={companionDrawerOpen}
        nativeFocused={focusedNativeApp !== null}
        allocateWindowZ={allocateWindowZ}
        getTopWindowZ={getTopWindowZ}
        onWaylandWindowFocus={handleStageWaylandWindowFocus}
        onWlandReady={handleStageWlandReady}
        onHostBrowserOpenReady={handleStageHostBrowserOpenReady}
        onOpenContextMenu={setContextMenu}
        onBrowserCanvasSummaryChange={setBrowserCanvasSummary}
        floatingObstacleRect={orbObstacleRect}
        highlightedSourceUrl={hoveredStageUrl}
        spatialTaskWindow={spatialTaskWindowData}
        onFilesUploaded={handleSpaceFilesUploaded}
        onWindowsChange={handleStageWindowsChange}
        spiritOrbVoiceActive={liveVoiceActive}
      />

      {/* Desktop toasts are now unified seamlessly beneath the Dynamic Island */}

      {/* Top Live Activity Capsule: Host Folder Approval or Browser Handoff */}
      {(() => {
        const recentId = (latestActivityEntry?.userId || latestActivityEntry?.client || '')
          .trim()
          .toLowerCase();
        const recentExternalClient = isBuiltinClientId(recentId)
          ? { id: recentId, name: BUILTIN_AGENT_META[recentId].name }
          : null;
        return (
          <>
            {!folderApprovalVisible ? (
              <HandoffBanner
                controlState={controlState}
                takeoverReason={takeoverReason}
                externalClient={recentExternalClient}
                externalWaiting={waitingExternalTakeover}
                deadlineAt={externalTakeoverDeadlineAt}
                onResumed={(mode) => {
                  setTakeoverReason(null);
                  if (mode === 'external_ready') {
                    pushDesktopToast({
                      id: `handoff-ext-ready-${Date.now()}`,
                      title: t('security.handoff.externalReadyTitle'),
                      body: recentExternalClient
                        ? t('security.handoff.externalReadyBodyNamed', {
                            name: recentExternalClient.name,
                          })
                        : t('security.handoff.externalReadyBody'),
                      tone: 'info',
                      createdAt: new Date().toISOString(),
                    });
                  }
                  void refreshStatus();
                }}
                onCancelled={() => {
                  setTakeoverReason(null);
                  void refreshStatus();
                }}
              />
            ) : null}

            <HostFolderApprovalBanner
              pending={pendingFolderLinks}
              externalClient={recentExternalClient}
              externalWaiting={waitingExternalTakeover}
              onResolved={(id, decision, mode) => {
                setPendingFolderLinks((prev) => prev.filter((r) => r.id !== id));
                if (decision === 'allow') {
                  if (mode === 'external_ready') {
                    pushDesktopToast({
                      id: `folder-ext-ready-${Date.now()}`,
                      title: t('security.handoff.externalReadyTitle'),
                      body: recentExternalClient
                        ? t('security.handoff.externalReadyBodyNamed', {
                            name: recentExternalClient.name,
                          })
                        : t('security.handoff.externalReadyBody'),
                      tone: 'info',
                      createdAt: new Date().toISOString(),
                    });
                  }
                  void refreshStatus();
                }
              }}
            />
          </>
        );
      })()}

      {/* Full-viewport interaction shield during AGENT_CONTROL: in embedMode blocks clicks; on local desktop yields immediately to physical click so user is never locked out */}
      {agentActive ? (
        <div
          className="hi0-agent-control-shield"
          aria-hidden="true"
          onPointerDown={(ev) => {
            if (!embedMode && ev.isTrusted) {
              handleTakeover(false);
              return;
            }
            ev.preventDefault();
            ev.stopPropagation();
          }}
          onMouseDown={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
          }}
          onClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
          }}
          onDoubleClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
          }}
          onContextMenu={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
          }}
        >
          <OverlayDragStrip zIndex={4240} />
        </div>
      ) : null}

      {/* Invisible native top drag strip + always-on Windows caption controls + Centered Floating Status Capsule */}
      <ShellWindowChrome
        windowsShell={windowsShell}
        showDragStrip={!fullscreenWindow && !setupModalOpen}
      />

      <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
        {!handoffVisible && !folderApprovalVisible && !fullscreenWindow && !setupModalOpen ? (
          <>
            <AgentActivityDrawer
            embedMode={embedMode}
            ambientHidden={ambientDynamicIslandHidden}
            suppressed={voiceBootstrapPhase === 'abyss'}
            handoffActive={handoffVisible}
            fullscreenOverlayActive={activityFullscreenOpen || Boolean(quickLookPath)}
            open={activityDrawerOpen}
            onOpenChange={setActivityDrawerOpen}
            requestedTab={drawerRequestedTab}
            onOpenMcpSettings={() => openSettingsAt('mcp')}
            controlState={controlState}
            controlLocked={controlLocked}
            agentStageActive={agentStageMode}
            recentOutputs={recentOutputs}
            recentClientCount={recentMcpClients.length}
            mcpClientsLoaded={agentStatusLoaded}
            connectedAgentCount={connectedAgentCount}
            hostMcpClients={hostMcpClients}
            customAgentUsers={customAgentUsers}
            onAgentChanged={handleDrawerAgentChanged}
            managedRunning={managedIsRunning}
            managedSessionId={managedAgent.stageSession?.id ?? null}
            managedHeartbeat={managedHeartbeat}
            managedLiveTail={managedLiveTail}
            onStopManaged={() => void managedActions.cancel()}
            pendingQuestion={managedPendingQuestion}
            onAnswerQuestion={(requestId, answers, action) =>
              managedActions.answerQuestion(
                requestId,
                answers,
                action,
                managedPendingQuestion?.sessionId,
              )
            }
            onNeedsYouCountChange={setIslandNeedsYouCount}
            takeoverReason={takeoverReason}
            pendingApprovals={approvalsState.pendingApprovals}
            decidingApprovalId={approvalsState.decidingApprovalId}
            onDecideApproval={handleDecideApproval}
            blockedNotice={blockedNotice}
            blockedEgressDomain={approvalsState.activeBlockedDomain}
            allowingDomain={approvalsState.allowingDomain}
            onQuickAllowDomain={handleAllowBlockedDomain}
            onDismissDomain={handleDismissBlockedDomain}
            onOpenNetworkSettings={handleDrawerOpenNetworkSettings}
            onDismissBlocked={handleDrawerDismissBlocked}
            onHandback={handleHandback}
            onLockHuman={handleLockHuman}
            onUnlockHuman={handleUnlockHuman}
            onPauseAgent={handlePauseAgent}
              onResumeAgent={handleResumeAgent}
              onOpenOutput={handleDrawerOpenOutput}
              onExpandWindow={handleDrawerExpandWindow}
            />
          </>
        ) : null}
      </Suspense>
      {!setupModalOpen ? (
        <DesktopToastLayer
          toasts={toasts}
          topBarOffset={toastTopOffset}
          onDismissToast={dismissToast}
        />
      ) : null}
      {/* Fallback quiet activity pill only when activity drawer has no entries yet */}
      {fallbackActivityPillVisible && fallbackActivitySummary ? (
        <div className="hi0-stage-pill">
          <span className="hi0-pill-dot hi0-pill-dot--agent" />
          <span>{fallbackActivitySummary}</span>
        </div>
      ) : null}

      {/* Live T3 Execution Tail Strip during Code Mode / shell streaming */}
      <StageLiveStreamStrip
        entry={runningActivityEntry}
        visible={liveStreamVisible}
        onOpenActivity={handleStreamOpenActivity}
      />

      {/* Fullscreen Top Edge Exit Bar & Bottom Dock Reveal Sensor */}
      {fullscreenWindow ? (
        <>
          {fsExitZoneVisible ? (
            <div
              className="hi0-fs-exit-zone"
              data-visible={fsBarPeek}
              onMouseEnter={() => setFsBarPeek(true)}
              onMouseLeave={() => setFsBarPeek(false)}
              onFocus={() => setFsBarPeek(true)}
              onBlur={(ev) => {
                if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) {
                  setFsBarPeek(false);
                }
              }}
            >
              <div className="hi0-fs-exit-pill">
                <span className="hi0-fs-exit-pill__title">
                  {fullscreenWindow.title || fullscreenWindow.appId || t('desktop.fullscreen.fallbackTitle')}
                </span>
                <ToggleButton
                  pressed={dockPeek}
                  className="hi0-fs-exit-pill__btn"
                  onClick={() => {
                    setDockPeek((prev) => {
                      const next = !prev;
                      if (next) {
                        requestAnimationFrame(() => {
                          dockNavRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
                        });
                      }
                      return next;
                    });
                  }}
                >
                  {dockPeek ? t('desktop.fullscreen.hideDock') : t('desktop.fullscreen.showDock')}
                </ToggleButton>
                <button
                  type="button"
                  className="hi0-fs-exit-pill__btn"
                  onClick={() => fullscreenWindow.setFullscreen(false)}
                >
                  {t('desktop.fullscreen.exit')}
                </button>
                <button
                  type="button"
                  className="hi0-fs-exit-pill__close"
                  aria-label={t('desktop.fullscreen.closeAria')}
                  onClick={() => fullscreenWindow.close()}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : null}
          <div
            className="hi0-dock-reveal-zone"
            aria-hidden="true"
            onMouseEnter={() => setDockPeek(true)}
          />
        </>
      ) : null}
      </div>

      {!agentStageMode && !fullscreenWindow && !setupModalOpen ? (
        !onboardingChecking ? (
          <ChromeButton
            className="hi0-desktop-menu-btn arc-ui"
            data-open={
              contextMenu?.ariaLabel === t('desktop.menu.openAria') &&
              Boolean(contextMenu?.triggerEl?.classList.contains('hi0-desktop-menu-btn'))
                ? 'true'
                : 'false'
            }
            data-action="open-desktop-menu"
            aria-label={t('desktop.menu.openAria')}
            aria-haspopup="menu"
            aria-expanded={
              contextMenu?.ariaLabel === t('desktop.menu.openAria') &&
              Boolean(contextMenu?.triggerEl?.classList.contains('hi0-desktop-menu-btn'))
            }
            title={t('desktop.menu.openAria')}
            onClick={(ev) => {
              const btn = ev.currentTarget;
              if (contextMenu?.triggerEl === btn) {
                setContextMenu(null);
                return;
              }
              const bounds = btn.getBoundingClientRect();
              openDesktopContextMenu(
                {
                  x: Math.round(bounds.right),
                  y: Math.round(bounds.top - 4),
                  side: 'top',
                  align: 'end',
                },
                btn,
              );
            }}
          >
            <MoreHorizontal size={17} strokeWidth={2} aria-hidden="true" />
          </ChromeButton>
        ) : null
      ) : null}

      {/* Layer 3: Compact Bottom Dock (strictly mounted in MCP embed mode; never rendered on desktop) */}
      {embedMode && !setupModalOpen ? (() => {
        const dockHidden =
          agentStageMode ||
          managedStageBarVisible ||
          (Boolean(fullscreenWindow) && !dockPeek);
        return (
      <nav
        ref={dockNavRef}
        className="hi0-dock"
        aria-label={t('dock.navAria')}
        data-hidden={dockHidden}
        aria-hidden={dockHidden || undefined}
        inert={dockHidden ? true : undefined}
        onMouseEnter={() => {
          if (fullscreenWindow) setDockPeek(true);
        }}
        onMouseLeave={() => {
          if (fullscreenWindow) setDockPeek(false);
        }}
        onFocus={() => {
          if (fullscreenWindow) setDockPeek(true);
        }}
        onBlur={(ev) => {
          if (fullscreenWindow && !ev.currentTarget.contains(ev.relatedTarget as Node | null)) {
            setDockPeek(false);
          }
        }}
      >
        {/* Section 1 (Left): Pinned Apps — Launchpad, Core & User-Pinned Apps, Settings */}
        <Tooltip content={t('dock.launchpad')}>
          <button
            type="button"
            className="hi0-dock__item"
            data-active={launcherOpen}
            aria-label={t('dock.launchpad')}
            aria-expanded={launcherOpen}
            onClick={() => setLauncherOpen((prev) => !prev)}
          >
            <SystemLauncherIcon size={26} />
          </button>
        </Tooltip>

        {pinnedDockItems.map((item) => {
          const matched = findMatchingWindows(windows, item);
          const nativeId = mapRuntimeIdToNativeApp(item.id);
          const nativeState = nativeId ? nativeApps[nativeId] : null;
          const isOpen = waylandReady
            ? matched.length > 0 || Boolean(nativeState?.open)
            : matched.length > 0 || item.running || Boolean(nativeState?.open);
          const isFocused =
            matched.some((w) => w.focused && !w.minimized) ||
            Boolean(nativeId && nativeState?.open && !nativeState.minimized && focusedNativeApp === nativeId);
          const isLaunching = launchingIds.has(item.id) && !isOpen;
          const title = formatAppTitle(item, locale);

          return (
            <span key={item.id} className="hi0-dock__slot">
              <Tooltip content={title}>
                <button
                  type="button"
                  className="hi0-dock__item"
                  data-app={item.id}
                  data-kind={item.kind ?? 'desktop'}
                  data-open={isOpen}
                  data-focused={isFocused}
                  data-launching={isLaunching}
                  aria-label={title}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => handleDockAppClick(item)}
                  onContextMenu={(ev) => openAppContextMenu(ev, item, 'dock', undefined, ev.currentTarget)}
                  onKeyDown={(ev) => {
                    if ((ev.shiftKey && ev.key === 'F10') || ev.key === 'ContextMenu') {
                      const bounds = ev.currentTarget.getBoundingClientRect();
                      openAppContextMenu(
                        ev,
                        item,
                        'dock',
                        { x: Math.round(bounds.left), y: Math.round(bounds.top - 8) },
                        ev.currentTarget,
                      );
                    }
                  }}
                >
                  <AppIcon app={item} size={26} />
                  <span className="hi0-dock__dot" data-open={isOpen} aria-hidden="true" />
                </button>
              </Tooltip>
              <ChromeButton
                className="hi0-dock__item-menu hi0-icon-hit-24"
                aria-label={t('dock.itemMenuAria', { title })}
                aria-haspopup="menu"
                title={t('dock.itemMenuAria', { title })}
                onClick={(ev) => {
                  const bounds = ev.currentTarget.getBoundingClientRect();
                  openAppContextMenu(
                    ev,
                    item,
                    'dock',
                    { x: Math.round(bounds.left), y: Math.round(bounds.top - 8) },
                    ev.currentTarget,
                  );
                }}
              >
                <MoreHorizontal size={11} strokeWidth={2.2} aria-hidden="true" />
              </ChromeButton>
            </span>
          );
        })}

        <Tooltip
          content={
            hasUpdateAvailable && updateInfo?.latestVersion
              ? `${t('catalog.app.settings')} · v${updateInfo.latestVersion}`
              : t('catalog.app.settings')
          }
        >
          <button
            type="button"
            className="hi0-dock__item"
            data-open={settingsOpen}
            data-active={settingsOpen}
            aria-label={
              hasUpdateAvailable
                ? t('dock.settings.updateAvailableAria', { title: t('catalog.app.settings') })
                : t('catalog.app.settings')
            }
            onClick={() => {
              if (!settingsOpen && hasUpdateAvailable) {
                setSettingsRequestedRoute({ route: 'general', seq: Date.now() });
              }
              setSettingsOpen((prev) => !prev);
            }}
          >
            <SystemSettingsIcon size={26} />
            {hasUpdateAvailable ? (
              <StatusBadge
                className="hi0-dock__badge"
                label={t('dock.settings.updateAvailable')}
              >
                1
              </StatusBadge>
            ) : null}
            <span className="hi0-dock__dot" data-open={settingsOpen} aria-hidden="true" />
          </button>
        </Tooltip>

        {/* Section 2 (Middle): Transient Running Apps (unpinned Linux and native apps) */}
        {renderedDynamicDock.length > 0 ? (
          <span
            className="hi0-dock__sep"
            data-exiting={renderedDynamicDock.every((entry) => entry.exiting)}
            aria-hidden="true"
          />
        ) : null}

        {renderedDynamicDock.map(({ item, exiting }) => {
          const matched = findMatchingWindows(windows, item);
          const nativeId = mapRuntimeIdToNativeApp(item.id);
          const nativeState = nativeId ? nativeApps[nativeId] : null;
          const isOpen = !exiting && (matched.length > 0 || Boolean(nativeState?.open));
          const isFocused =
            !exiting &&
            (matched.some((w) => w.focused && !w.minimized) ||
              Boolean(nativeId && nativeState?.open && !nativeState.minimized && focusedNativeApp === nativeId));
          const isLaunching = !exiting && launchingIds.has(item.id) && !isOpen;
          const title = formatAppTitle(item, locale);

          return (
            <span
              key={item.id}
              className="hi0-dock__slot"
              data-dynamic="true"
              data-exiting={exiting}
            >
              <Tooltip content={title}>
                <button
                  type="button"
                  className="hi0-dock__item"
                  data-app={item.id}
                  data-kind={item.kind ?? 'desktop'}
                  data-open={isOpen}
                  data-focused={isFocused}
                  data-launching={isLaunching}
                  disabled={exiting}
                  aria-label={title}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => handleDockAppClick(item)}
                  onContextMenu={(ev) => openAppContextMenu(ev, item, 'dock', undefined, ev.currentTarget)}
                  onKeyDown={(ev) => {
                    if ((ev.shiftKey && ev.key === 'F10') || ev.key === 'ContextMenu') {
                      const bounds = ev.currentTarget.getBoundingClientRect();
                      openAppContextMenu(
                        ev,
                        item,
                        'dock',
                        { x: Math.round(bounds.left), y: Math.round(bounds.top - 8) },
                        ev.currentTarget,
                      );
                    }
                  }}
                >
                  <AppIcon app={item} size={26} />
                  <span className="hi0-dock__dot" data-open={isOpen} aria-hidden="true" />
                </button>
              </Tooltip>
              {!exiting ? (
                <ChromeButton
                  className="hi0-dock__item-menu hi0-icon-hit-24"
                  aria-label={t('dock.itemMenuAria', { title })}
                  aria-haspopup="menu"
                  title={t('dock.itemMenuAria', { title })}
                  onClick={(ev) => {
                    const bounds = ev.currentTarget.getBoundingClientRect();
                    openAppContextMenu(
                      ev,
                      item,
                      'dock',
                      { x: Math.round(bounds.left), y: Math.round(bounds.top - 8) },
                      ev.currentTarget,
                    );
                  }}
                >
                  <MoreHorizontal size={11} strokeWidth={2.2} aria-hidden="true" />
                </ChromeButton>
              ) : null}
            </span>
          );
        })}

        {/* Section 3 (Right): Stacks (Workspace Outputs Stack) */}
        <span className="hi0-dock__sep" aria-hidden="true" />

        {embedMode ? (
          <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
            <DockOutputsStack
              windowOpen={activityFullscreenOpen}
              dockHidden={dockHidden}
              outputs={recentOutputs}
              unseenCount={unseenOutputsCount}
              onToggleOutputs={() => {
                setActivityDrawerOpen(false);
                setLauncherOpen(false);
                if (activityFullscreenOpen) {
                  closeNativeApp('activity');
                } else {
                  openNativeApp('activity', ACTIVITY_OUTPUTS_TARGET);
                }
              }}
            />
          </Suspense>
        ) : null}
      </nav>
        );
      })() : null}

      {/* Layer 4: Frosted Glass Applications Launchpad */}
      <OverlayDialog
        open={launcherOpen}
        onOpenChange={setLauncherOpen}
        aria-label={t('dock.launchpad')}
        onEscapeKeyDown={(ev) => {
          if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.LAUNCHER)) {
            ev.preventDefault();
          }
        }}
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          searchInputRef.current?.focus({ preventScroll: true });
        }}
        onPointerDownOutside={(ev) => {
          if (contextMenu) ev.preventDefault();
        }}
        asChild
      >
        <div
          className="hi0-launcher"
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) {
              setLauncherOpen(false);
            }
          }}
        >
          <OverlayDragStrip />
          <div className="hi0-launcher__sheet">
            <div className="hi0-launcher__header">
              <form
                className="hi0-launcher__spotlight-row"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  if (filteredLauncherApps.length > 0) {
                    handleLauncherItemActivate(filteredLauncherApps[0].id);
                  }
                }}
              >
                <Search size={18} strokeWidth={2.1} className="hi0-launcher__spotlight-icon" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="text"
                  className="hi0-launcher__spotlight-input"
                  aria-label={t('desktop.launcher.searchAria')}
                  placeholder={t('common.search')}
                  value={searchQuery}
                  onChange={(ev) => setSearchQuery(ev.target.value)}
                />
                {searchQuery ? (
                  <button
                    type="button"
                    className="hi0-launcher__spotlight-clear"
                    aria-label={t('desktop.launcher.clearSearchAria')}
                    onClick={() => setSearchQuery('')}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                ) : null}
              </form>
            </div>

            <MacScrollArea className="hi0-launcher__scroll">
              {(() => {
                const panelBody =
                  filteredLauncherApps.length === 0 && searchQuery.trim() ? (
                    <div className="hi0-launcher__empty">
                      <EmptyState
                        title={t('desktop.launcher.noMatchTitle')}
                        icon={<Search size={20} />}
                      />
                    </div>
                  ) : filteredLauncherApps.length === 0 ? (
                    <div className="hi0-launcher__empty-text">{t('desktop.launcher.emptyCategory')}</div>
                  ) : (
                    <div className="hi0-launcher__grid-wrap">
                  {(() => {
                    const renderTile = (item: GuestAppInfo) => {
                      const isPinnedArtifact = item.id.startsWith('__hi0_artifact__:');
                      const isBuiltinModal =
                        isPinnedArtifact ||
                        item.id === '__hi0_activity__' ||
                        item.id === '__hi0_settings__';
                      const matched = !isBuiltinModal ? findMatchingWindows(windows, item) : [];
                      const nativeId = mapRuntimeIdToNativeApp(item.id);
                      const isNativeOpen = Boolean(nativeId && nativeApps[nativeId]?.open);
                      const isRunning = item.running || matched.length > 0 || isNativeOpen;
                      const canPinOrUnpin = item.installed && !isPinnedDockApp(item);
                      const canCloseWindow = matched.length > 0 || isNativeOpen;
                      const canUninstall =
                        item.installed && !item.preinstalled && item.kind !== 'builtin';
                      const hasTileMenu =
                        !isBuiltinModal && (canPinOrUnpin || canCloseWindow || canUninstall);
                      const title = isBuiltinModal ? (item.title ?? item.id) : formatAppTitle(item, locale);
                      return (
                        <div key={item.id} className="hi0-launcher__tile-wrap" data-app={item.id}>
                          <button
                            type="button"
                            className="hi0-launcher__tile"
                            data-app={item.id}
                            data-installed="true"
                            data-running={isRunning}
                            onClick={() => handleLauncherItemActivate(item.id)}
                            onContextMenu={(ev) => {
                              if (hasTileMenu) openAppContextMenu(ev, item, 'launcher');
                            }}
                          >
                            <span className="hi0-launcher__icon">
                              <AppIcon app={item} size={60} />
                            </span>
                            <span className="hi0-launcher__name">{title}</span>
                            {isRunning ? <span className="hi0-launcher__dot" aria-hidden="true" /> : null}
                          </button>

                          {hasTileMenu ? (
                            <button
                              type="button"
                              className="hi0-launcher__tile-menu"
                              aria-label={t('desktop.launcher.manageTileAria', { title })}
                              title={title}
                              onClick={(ev) => {
                                const rect = ev.currentTarget.getBoundingClientRect();
                                openAppContextMenu(ev, item, 'launcher', {
                                  x: Math.round(rect.left),
                                  y: Math.round(rect.bottom + 4),
                                });
                              }}
                            >
                              <MoreHorizontal size={13} strokeWidth={2.1} aria-hidden="true" />
                            </button>
                          ) : null}
                        </div>
                      );
                    };

                    if (!searchQuery.trim() && filteredLauncherApps.length > 6) {
                      return (
                        <>
                          <div className="hi0-launcher__grid">
                            {filteredLauncherApps.slice(0, 6).map((item) => renderTile(item))}
                          </div>
                          <div className="hi0-launcher__divider" aria-hidden="true" />
                          <div className="hi0-launcher__grid">
                            {filteredLauncherApps.slice(6).map((item) => renderTile(item))}
                          </div>
                        </>
                      );
                    }
                    return (
                      <div className="hi0-launcher__grid">
                        {filteredLauncherApps.map((item) => renderTile(item))}
                      </div>
                    );
                  })()}
                </div>
                  );
                return panelBody;
              })()}
            </MacScrollArea>
          </div>
        </div>
      </OverlayDialog>

      {/* First-Party Native Full-Screen Historical Tasks Surface */}
      <SurfaceErrorBoundary
        surfaceName={t('activity.historyPanel.title')}
        presentation="overlay"
        resetKey={nativeApps.activity?.open ? 'open' : 'closed'}
        onClose={() => closeNativeApp('activity')}
      >
        <NativeAppManager
          windows={nativeApps}
          focusedId={focusedNativeApp}
          recentOutputs={recentOutputs}
          agentControlActive={agentActive}
          onFocus={focusNativeApp}
          onMinimize={minimizeNativeApp}
          onClose={closeNativeApp}
          onOpenQuickLook={handleNativeOpenQuickLook}
          onOpenHostFileManager={handleNativeOpenHostFileManager}
          onFilesUploaded={handleSpaceFilesUploaded}
          onOpenMcpSettings={openDynamicIslandConnect}
          onOpenAgentSettings={handleNativeOpenAgentSettings}
        />
      </SurfaceErrorBoundary>

      {/* Human-First Artifact Workbench (floating cleanly above Niri Agent Stage & strictly below Spirit Orb) */}
      <SurfaceErrorBoundary
        surfaceName="Artifact Workbench"
        presentation="overlay"
        resetKey={activeArtifactWorkbench?.artifactId ?? ''}
        onClose={() => setActiveArtifactWorkbench(null)}
      >
        {activeArtifactWorkbench ? (
          <Suspense fallback={<ModalSuspenseFallback />}>
            <ArtifactWorkbenchOverlay
              artifactId={activeArtifactWorkbench.artifactId}
              initialTitle={activeArtifactWorkbench.title}
              initialPreviewUrl={activeArtifactWorkbench.previewUrl}
              companionOpen={companionDrawerOpen}
              topStripVisible={workspaceStripVisible}
              stageToggle={
                activeDesktopId !== 'home' && desktopViewMode === 'artifact'
                  ? {
                      hasStage: true,
                      onShowStage: () => {
                        setDesktopViewMode('stage');
                        setActiveArtifactWorkbench(null);
                      },
                    }
                  : undefined
              }
              onClose={() => setActiveArtifactWorkbench(null)}
            />
          </Suspense>
        ) : null}
      </SurfaceErrorBoundary>

      {/* Unified Desktop Quick Look Overlay (standalone & Task History instant preview) */}
      <SurfaceErrorBoundary
        surfaceName="Quick Look"
        presentation="overlay"
        resetKey={quickLookPath ?? ''}
        onClose={handleQuickLookClose}
      >
        {quickLookMounted || Boolean(quickLookPath) ? (
          <Suspense fallback={<ModalSuspenseFallback />}>
            <SpaceQuickLookOverlay
              filePath={quickLookPath}
              recentOutputs={quickLookSiblings ?? recentOutputs}
              originRect={quickLookOriginRect}
              canvasBackdrop={activityFullscreenOpen}
              onClose={handleQuickLookClose}
              onSelectPath={handleQuickLookSelectPath}
              onUpgradeToArtifact={(relPath, title) => {
                setQuickLookPath(null);
                setNativeApps((prev) =>
                  prev.activity.open ? { ...prev, activity: { ...prev.activity, open: false } } : prev,
                );
                const fullPath = relPath.startsWith('/') ? relPath : `/workspace/${relPath}`;
                const prompt =
                  locale === 'en'
                    ? `Build an interactive offline dashboard Artifact from \`${fullPath}\` (${title}) using \`hi0_artifact_publish\` and verify it with \`hi0_artifact_check\`.`
                    : `基于 \`${fullPath}\`（${title}）用 \`hi0_artifact_publish\` 发布一个可交互的离线探索看板 Artifact，并用 \`hi0_artifact_check\` 做真浏览器视觉验收。`;
                void managedActions.sendPrompt(prompt);
              }}
            />
          </Suspense>
        ) : null}
      </SurfaceErrorBoundary>

      {/* System Settings Window (General + Appearance & Wallpaper + AI Apps + Resources & Network) */}
      {settingsOpen ? (
        <SurfaceErrorBoundary
          surfaceName={t('settings.dialogAria')}
          presentation="overlay"
          resetKey={settingsRequestedRoute?.seq ?? 0}
          onClose={() => setSettingsOpen(false)}
        >
          <SettingsModal
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            requestedRoute={settingsRequestedRoute}
            theme={theme}
            themePreference={themePreference}
            onThemeChange={handleUserThemePreferenceChange}
            onThemePreferenceChange={handleUserThemePreferenceChange}
            customWallpaperUrl={customWallpaperUrl}
            uploadingWallpaper={uploadingWallpaper}
            onUploadWallpaper={(file) => void handleWallpaperFile(file)}
            onRemoveCustomWallpaper={() => void handleRemoveCustomWallpaper()}
            restarting={restarting}
            onRestartVm={() => void handleRestartVm()}
            pausing={pausing}
            resuming={resuming}
            vmLifecycleState={hubStatus.vmLifecycleState}
            onPauseVm={() => void handlePauseVm()}
            onResumeVm={() => void handleResumeVm()}
            onSnapshotRestored={() => {
              setWindows([]);
              void refreshStatus();
            }}
            resetting={resetting}
            onResetVm={() => void handleResetVm()}
            workspaceDir={workspaceDir}
            egressMode={hubStatus.egressMode}
            onAgentChanged={() => {
              void refreshMcpClients();
              void managedActions.refreshStatus();
            }}
            onOpenMcpConnect={() => {
              setSettingsOpen(false);
              openDynamicIslandConnect();
            }}
            onOpenOnboarding={openOnboardingSetup}
            onReplayVoiceBootstrap={handleReplayVoiceBootstrap}
            onOpenSpaceFinder={() => void handleOpenSpaceFinder()}
            onChangeSpaceDir={() => void handleChangeSpaceDir()}
            initialUpdateInfo={updateInfo}
            onUpdateInfoChange={setUpdateInfo}
            onUninstalled={({ removedRuntime, removedAppData }) => {
              setSettingsOpen(false);
              autoConnectPromptedRef.current = false;
              void refreshMcpClients();
              if (removedRuntime || removedAppData) {
                if (removedAppData) {
                  resetActivitySidebarStoreForTest();
                }
                try {
                  localStorage.removeItem('hi0.onboarding.v1.done');
                  sessionStorage.removeItem('hi0.stage.sessionId');
                  sessionStorage.removeItem('hi0.browser.minimized');
                } catch {
                  // Ignore storage errors
                }
                setHubWorkspaceDir('');
                setWindows([]);
                setOnboardingDefaultDir('');
                setOnboardingStepReq((prev) => ({
                  step: 'login',
                  seq: prev.seq + 1,
                  reconfigure: false,
                }));
                setOsOnboardingOpen(true);
                void hubFetch('/api/space')
                  .then((r) => (r.ok ? r.json() : null))
                  .then(
                    (
                      data: {
                        ok?: boolean;
                        defaultSpaceDir?: string;
                        spaceDir?: string;
                        space?: { defaultSpaceDir?: string };
                      } | null,
                    ) => {
                      const nextDir =
                        data?.defaultSpaceDir || data?.space?.defaultSpaceDir || data?.spaceDir;
                      if (data?.ok && nextDir) {
                        setOnboardingDefaultDir(nextDir);
                      }
                    },
                  )
                  .catch(() => null);
              }
            }}
          />
        </SurfaceErrorBoundary>
      ) : null}

      {setupModalOpen ? (
        <SurfaceErrorBoundary
          surfaceName={t('onboarding.os.cardTitle')}
          presentation="overlay"
          resetKey={`${onboardingStepReq.step}:${onboardingStepReq.seq}:${onboardingStepReq.reconfigure ? 'reconfigure' : 'setup'}`}
          onClose={() => {
            setOnboardingStepReq((prev) => ({ ...prev, reconfigure: false }));
            setOnboardingDefaultDir(null);
            setOsOnboardingOpen(false);
            void refreshStatus();
            void managedActions.refreshStatus();
          }}
        >
          <Suspense fallback={<ModalSuspenseFallback />}>
            <Hi0Onboarding
              open
              workspaceDir={workspaceDir}
              defaultSpaceDir={onboardingDefaultDir}
              spaceInitialized={onboardingDefaultDir === null}
              reconfigureMode={onboardingStepReq.reconfigure}
              initialStep={onboardingStepReq.step}
              stepSeq={onboardingStepReq.seq}
              onSpaceInitialized={(dir) => {
                setOsOnboardingOpen(true);
                setOnboardingDefaultDir(null);
                setHubWorkspaceDir(dir);
                void refreshMcpClients();
                void refreshStatus();
              }}
              onAgentChanged={() => {
                void refreshMcpClients();
                return managedActions.refreshStatus();
              }}
              onComplete={() => {
                try {
                  localStorage.setItem('hi0.onboarding.v1.done', 'true');
                } catch {
                  // Ignore
                }
                void hubFetch('/api/space/voice-bootstrap/complete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ completedAt: new Date().toISOString() }),
                }).catch(() => null);
                if (typeof window !== 'undefined') {
                  const cleaned = stripOnboardingQueryParam(window.location.href);
                  if (cleaned) {
                    try {
                      window.history.replaceState(window.history.state, '', cleaned);
                    } catch {
                      // Ignore history API restrictions
                    }
                  }
                }
                setDesktopRevealing(true);
                window.setTimeout(() => setDesktopRevealing(false), 640);
                setOnboardingStepReq((prev) => ({ ...prev, reconfigure: false }));
                setOsOnboardingOpen(false);
                void refreshMcpClients();
                void refreshStatus();
                void managedActions.refreshStatus();
              }}
              onPrepareVoiceBootstrap={(opts) => {
                spiritOrbDockRef.current?.prepareBootstrapAudio(opts);
              }}
              onCancelVoiceBootstrapPrep={() => {
                spiritOrbDockRef.current?.cancelBootstrapAudioPrep();
              }}
              onStartVoiceBootstrap={handleStartVoiceBootstrap}
              onHeroOrbSlotChange={setOnboardingHeroSlot}
              onStartVoiceSession={() => {
                try {
                  localStorage.setItem('hi0.onboarding.v1.done', 'true');
                } catch {
                  // Ignore
                }
                setDesktopRevealing(true);
                window.setTimeout(() => setDesktopRevealing(false), 640);
                setOnboardingStepReq((prev) => ({ ...prev, reconfigure: false }));
                setOsOnboardingOpen(false);
                void refreshMcpClients();
                void refreshStatus();
                void managedActions.refreshStatus();
                setAutoStartVoiceSeq((prev) => prev + 1);
              }}
              onClose={() => {
                setOnboardingStepReq((prev) => ({ ...prev, reconfigure: false }));
                setOsOnboardingOpen(false);
                void refreshStatus();
                void managedActions.refreshStatus();
              }}
            />
          </Suspense>
        </SurfaceErrorBoundary>
      ) : null}

      {contextMenu ? (
        <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
          <SystemContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
        </Suspense>
      ) : null}

      <Dialog
        open={confirmUninstallApp !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmUninstallApp(null);
        }}
      >
        <DialogContent
          title={
            confirmUninstallApp
              ? t('desktop.uninstall.title', { name: formatAppTitle(confirmUninstallApp, locale) })
              : t('menu.app.uninstall')
          }
          closeLabel={t('common.cancel')}
        >
          <div className="hi0-confirm-body">
            <p className="hi0-confirm-text">{t('desktop.uninstall.description')}</p>
            <div className="hi0-confirm-actions">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setConfirmUninstallApp(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={!confirmUninstallApp || uninstallingAppId === confirmUninstallApp.id}
                onClick={() => {
                  if (!confirmUninstallApp) return;
                  const targetId = confirmUninstallApp.id;
                  setConfirmUninstallApp(null);
                  void handleUninstallApp(targetId);
                }}
              >
                {t('desktop.uninstall.confirm')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>

    {/* Pure black abyss veil (#05070B, zero blur, opacity-only 900ms fade) sitting ABOVE desktop & BELOW the single SpiritOrbDock */}
    {voiceBootstrapPhase === 'abyss' || voiceBootstrapPhase === 'revealing' ? (
      <div
        className="hi0-abyss-veil"
        data-revealing={voiceBootstrapPhase === 'revealing' ? 'true' : undefined}
        style={{ '--hi0-abyss-bg': '#05070B' } as React.CSSProperties}
        aria-hidden="true"
      />
    ) : null}

    {/* Sculptural WebGL Spirit Orb (Root stacking context so Act 1 hero orb elevates cleanly above Onboarding Portal and glides in-place into Act 2 & Desktop) */}
    <SurfaceErrorBoundary surfaceName="Spirit Orb" resetKey={managedAgent.stageSession?.id ?? null}>
      <SpiritOrbDock
        visible={spiritOrbDockVisible}
        aboveOverlay={spiritOrbAboveOverlay}
        onLiveVoiceActiveChange={setLiveVoiceActive}
        onboardingHeroSlot={
          setupModalOpen && voiceBootstrapPhase === 'inactive' ? onboardingHeroSlot : null
        }
        suspendVoice={
          voiceBootstrapPhase !== 'inactive'
            ? false
            : embedMode || setupModalOpen || onboardingChecking || hubOffline
        }
        configured={managedAgent.configured}
        bootstrapPhase={voiceBootstrapPhase}
        bootstrapRuntimeReady={Boolean(waylandReady || voiceBootstrapRuntime.ready)}
        bootstrapRuntimePercent={waylandReady ? 100 : voiceBootstrapRuntime.percent}
        onBootstrapPhaseChange={setVoiceBootstrapPhase}
        onCompleteVoiceBootstrap={handleCompleteVoiceBootstrap}
        onAbortVoiceBootstrapToOnboarding={handleAbortVoiceBootstrapToOnboarding}
        onLaunchBootstrapMission={handleLaunchBootstrapMission}
        dockHandleRef={spiritOrbDockRef}
        topBannerVisible={topBannerVisible || workspaceStripVisible}
        wallpaperTone={shownWallpaper ? (shownWallpaper.luma >= 0.54 ? 'light' : 'dark') : theme}
        backdropOccluded={
          windows.some((w) => !w.minimized) ||
          (browserCanvasSummary.tabCount > 0 && !browserCanvasSummary.minimized) ||
          browserCanvasSummary.overviewActive ||
          Boolean(spatialTaskWindowData) ||
          Boolean(activeArtifactWorkbench) ||
          Boolean(quickLookPath) ||
          settingsOpen ||
          launcherOpen ||
          nativeApps.activity.open
        }
        artifactStageKey={
          activeArtifactWorkbench
            ? `${activeArtifactWorkbench.artifactId}:${activeArtifactWorkbench.previewUrl ?? ''}`
            : null
        }
        suppressOverheadThinkingPill={Boolean(spatialTaskWindowData)}
        onOpenTextVenue={!embedMode && voiceBootstrapPhase === 'inactive' ? openTextVenue : undefined}
        companionOpen={companionDrawerOpen}
        companionSide={companionSide}
        orbStyle={desktopCustom.orbStyle}
        session={activeTaskSession ?? companionSession}
        heartbeat={activeTaskHeartbeat ?? managedAgent.stageHeartbeat}
        requestedStage={orbRequestedStage}
        autoStartVoiceSeq={autoStartVoiceSeq}
        onObstacleRectChange={handleOrbObstacleRectChange}
        onDismissSidecar={(queryId) => managedActions.dismissSidecar(queryId)}
        lastError={managedAgent.lastError}
        liveActivityTail={managedLiveTail}
        pendingDecisionsCount={stageNeedsYouCount}
        onSendPrompt={async (text, mode, opts) => {
          if (opts?.forceNewSession) {
            return managedActions.sendPrompt(text, mode, opts);
          }
          // Strictly route by the real currently viewed OPEN Task Desktop — NEVER let a stale
          // persisted `stageSession.id` (`desktopSlot: null`) override Home Desktop 0.
          const targetDesktop =
            activeDesktopId !== 'home' &&
            !activeDesktopId.startsWith('ext:') &&
            openTaskDesktops.some((d) => d.id === activeDesktopId)
              ? activeDesktopId
              : null;
          const res = await managedActions.interactWithHi0(text, {
            activeSessionId: targetDesktop,
            channel: 'orb',
            mode,
            images: opts?.images,
          });
          if (res?.createdDesktop) {
            setActiveDesktopId(res.desktopSessionId);
            setDesktopViewMode('artifact');
            setActiveArtifactWorkbench(null);
          }
          return (res?.session && 'messages' in res.session ? res.session : null);
        }}
        onCancel={() => {
          const runningTargetId =
            activeTaskSession &&
            (activeTaskSession.status === 'running' ||
              activeTaskSession.status === 'waiting_question' ||
              activeTaskSession.status === 'waiting_human')
              ? activeTaskSession.id
              : companionSession?.id;
          return managedActions.cancel(runningTargetId ?? undefined);
        }}
        onAnswerQuestion={(requestId, answers, action) =>
          managedActions.answerQuestion(requestId, answers, action)
        }
        onCreateNewSession={() => managedActions.createNewSession()}
        onOpenFullActivitySession={(sessionId) => {
          if (sessionId) {
            managedActions.selectSession(sessionId, true);
          }
          setCompanionDrawerOpen(true);
        }}
        onOpenAgentSettings={() =>
          managedAgent.configured ? openSettingsAt('agent') : openOnboardingSetup('login')
        }
        onOpenSystemSettings={() => setSettingsOpen(true)}
      />
    </SurfaceErrorBoundary>
    </IntelligentUiActionProvider>
  );
}
