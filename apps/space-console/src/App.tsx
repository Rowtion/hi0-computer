import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LayoutGroup, motion } from 'motion/react';
import type { ActivitySummaryI18n, ControlState, HubServerEvent } from '@hi0/protocol';
import type { WindowEntry, Wland } from 'wland/client';
import {
  Download,
  ExternalLink,
  LoaderCircle,
  Minimize2,
  MoreHorizontal,
  Package,
  Palette,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Shuffle,
  Trash2,
  X,
} from 'lucide-react';
import {
  Button,
  Dialog,
  DialogContent,
  EmptyState,
  Tooltip,
} from './ui';
import { MacScrollArea } from './components/MacScrollArea';
import { DockOutputsStack } from './components/DockOutputsStack';
import { ShellWindowChrome } from './components/ShellWindowChrome';
import { SpaceQuickLookOverlay } from './components/SpaceQuickLookOverlay';
import { ACTIVITY_IMAGE_EXTS, extOfName, normalizeWorkspaceRel } from './native-apps/activity-helpers';
import { formatActivitySummary, type LocalizableActivitySummary } from './lib/activity-summary';
import { isWindowsDesktopShell } from './lib/host-platform';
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
  AgentActivityDrawer,
  type IslandCustomAgentUser,
} from './agent-island';
import type {
  BlockedAgentNotice,
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveActivityHighlight,
  LiveWorkspaceOutput,
} from './types/activity';
import {
  SystemContextMenu,
  type ContextMenuEntry,
  type ContextMenuState,
} from './SystemContextMenu';
import { HostFolderApprovalBanner } from './chat/HostFolderApprovalBanner';
import { HandoffBanner } from './chat/HandoffBanner';
import type { RuntimeGpuInfo, RuntimeResourcesInfo, SettingsRouteId } from './chat/SettingsModal';
import {
  mapRuntimeIdToNativeApp,
  NativeAppManager,
  type NativeAppId,
  type NativeAppWindowState,
} from './native-apps/NativeAppManager';
import { classifyWorkspaceFile } from './native-apps/file-types';
import type { ThemePreference } from './onboarding/Hi0Onboarding';
import type { HostMcpClientStatus } from './onboarding/ai-agents';

import { lazyWithReload, requestAppReload, shouldReloadForBuildId } from './lib/lazy-with-reload';

const SettingsModal = lazyWithReload(() =>
  import('./chat/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const Hi0Onboarding = lazyWithReload(() =>
  import('./onboarding/Hi0Onboarding').then((m) => ({ default: m.Hi0Onboarding })),
);
import {
  BUILTIN_AGENT_META,
  isBuiltinClientId,
} from './onboarding/ai-agents';
import type { Hi0UpdateInfo } from './components/UpdateAvailableModal';
import { DemoUnsupportedModal } from './demo/DemoUnsupportedModal';
import { getDemoCopy } from './demo/demo-helpers';
import {
  openInFinder,
  selectSpaceDir,
  type PendingHostFolderLinkRequest,
  type SpaceStatusResponse,
} from './chat/space-types';
import {
  isHandoffVisible,
  resolveHandoffTargetApp,
} from './chat/security-helpers';
import {
  computeDockApps,
  CORE_APP_CATEGORIES,
  DEFAULT_GUEST_APPS,
  filterLauncherApps,
  findMatchingWindows,
  formatAppTitle,
  getLocalizedCategoryLabel,
  isDesktopGuiApp,
  isPinnedDockApp,
  resolveUnifiedAppCategory,
  type GuestAppInfo,
  type UnifiedAppCategory,
} from './app-catalog';
import { applyHostSuggestedLocale, setLocale, useI18n } from './i18n';
import { appendViewerTokenToUrl } from './lib/hub-auth';
import {
  WlandStage,
  type CapsuleActionPayload,
  type RuntimeAppId,
  type StageBootstrapIssue,
} from './WlandStage';
import {
  nextRandomWallpaper,
  selectWallpaper,
  syncCustomWallpaper,
  syncServerWallpaperState,
} from './wallpapers';
import { WallpaperCredit, WallpaperLayer } from './components/WallpaperLayer';

interface LaunchCompatibilityIssue {
  code: string;
  app: string;
  title?: string;
  reason?: string;
  suggestion?: string;
  error?: string;
  message?: string;
  detectedAt?: number;
}

interface StatusResponse {
  ok: boolean;
  demoMode?: boolean;
  demoExpiresAt?: number;
  demoMcpUrl?: string;
  demoSessionId?: string;
  control: {
    state: ControlState;
    epoch: number;
    locked?: boolean;
  };
  waitingExternalTakeover?: boolean;
  vm: {
    runtime: string;
    vmName: string;
    image: string;
    vmRunning: boolean;
    waylandReady: boolean;
    firewallActive?: boolean;
    blockedCidrs?: string[];
    resources?: RuntimeResourcesInfo;
    gpu?: RuntimeGpuInfo;
    workspaceDir: string;
    apps: GuestAppInfo[];
    recentLaunchIssues?: LaunchCompatibilityIssue[];
  };
  bootstrap?: {
    phase: string;
    ready: boolean;
    imagePresent?: boolean | null;
    runtimeEngine?: 'apple-container' | 'wsl2' | 'docker' | 'podman';
    error: string | null;
    errorCode: string | null;
    containerDownloadUrl?: string;
  };
}

interface WallpaperResponse {
  ok: boolean;
  hasCustom: boolean;
  url: string | null;
  state?: unknown;
}

function detectImageMime(file: File): string {
  const lowerName = file.name.toLowerCase();
  if (file.type && file.type !== 'application/octet-stream') return file.type;
  if (lowerName.endsWith('.heic') || lowerName.endsWith('.heif')) return 'image/heic';
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

interface DesktopNotificationPayload {
  id: string;
  title: string;
  body?: string;
  tone: 'info' | 'success' | 'warning';
  createdAt?: string;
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
      const params = new URLSearchParams(window.location.search);
      const queryTheme = params.get('theme');
      if (params.get('mcp') === '1' && (queryTheme === 'light' || queryTheme === 'dark')) {
        return queryTheme;
      }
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
    window.hi0Native?.setTheme?.(theme);
    if (!mcpEmbedMode) {
      try {
        localStorage.setItem('hi0.theme', themePreference);
      } catch {
        // Ignore
      }
    }
  }, [theme, themePreference, mcpEmbedMode]);

  const userPickedEmbedThemeRef = useRef(false);
  const remoteThemeSyncRef = useRef(false);

  const handleUserThemePreferenceChange = useCallback(
    (next: ThemePreference) => {
      userPickedEmbedThemeRef.current = true;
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
      const msg = ev.data as { type?: unknown; theme?: unknown; locale?: unknown } | null;
      if (!msg || typeof msg !== 'object' || msg.type !== 'hi0-mcp-host-context') return;
      if (!userPickedEmbedThemeRef.current && (msg.theme === 'light' || msg.theme === 'dark')) {
        setThemePreference(msg.theme);
      }
      if (typeof msg.locale === 'string' && msg.locale.trim()) {
        applyHostSuggestedLocale(msg.locale.trim());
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
  const [demoMode, setDemoMode] = useState<boolean>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('demo') === '1') return true;
      const host = window.location.hostname.toLowerCase();
      return host === 'demo.hi0.app' || host.startsWith('demo.');
    } catch {
      return false;
    }
  });
  const [demoUnsupported, setDemoUnsupported] = useState<{ open: boolean; reason?: string | null }>({
    open: false,
    reason: null,
  });
  const showDemoUnsupported = useCallback((reason?: string) => {
    setDemoUnsupported({ open: true, reason: reason ?? null });
  }, []);

  // In online demo mode, send a lightweight keep-alive heartbeat every 60s only while the tab
  // is visible and the visitor is genuinely interacting (pointer/keyboard/video playback).
  // Idle or closed tabs send nothing so the cloud sandbox reclaims cleanly after 5 minutes.
  useEffect(() => {
    if (!demoMode) return;
    let lastActiveAt = Date.now();
    let lastPingAt = Date.now();
    let stopped = false;

    const markActive = () => {
      lastActiveAt = Date.now();
    };

    const isWatchingVideo = () =>
      Array.from(document.querySelectorAll('video')).some(
        (v) => !v.paused && !v.ended && v.readyState >= 2,
      );

    const sendPing = () => {
      if (stopped || document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastPingAt < 45_000) return;
      if (now - lastActiveAt > 90_000 && !isWatchingVideo()) return;
      lastPingAt = now;
      void fetch('/api/demo/ping', { method: 'POST', keepalive: true })
        .then((res) => {
          if (res.status === 410) stopped = true;
        })
        .catch(() => undefined);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        lastActiveAt = Date.now();
        sendPing();
      }
    };

    const events: Array<keyof WindowEventMap> = [
      'pointerdown',
      'pointermove',
      'keydown',
      'wheel',
      'touchstart',
    ];
    for (const ev of events) {
      window.addEventListener(ev, markActive, { passive: true });
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    const timer = window.setInterval(sendPing, 60_000);

    return () => {
      stopped = true;
      window.clearInterval(timer);
      for (const ev of events) {
        window.removeEventListener(ev, markActive);
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [demoMode]);
  const [updateInfo, setUpdateInfo] = useState<Hi0UpdateInfo | null>(null);
  const updateCheckedOnBootRef = useRef(false);
  const hasUpdateAvailable =
    !demoMode && Boolean(updateInfo?.ok && updateInfo.updateAvailable && updateInfo.latestVersion);

  const [osOnboardingOpen, setOsOnboardingOpen] = useState<boolean>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const host = window.location.hostname.toLowerCase();
      if (
        params.get('demo') === '1' ||
        params.get('embed') === '1' ||
        host === 'demo.hi0.app' ||
        host.startsWith('demo.')
      ) {
        return false;
      }
      if (params.get('onboarding') === '1') return true;
      if (params.get('onboarding') === '0') return false;
      return localStorage.getItem('hi0.onboarding.v1.done') !== 'true';
    } catch {
      return false;
    }
  });
  const onboardingAutoSkipCheckedRef = useRef(false);

  // If opened from an external browser or IDE side-pane (fresh localStorage) while Hi0 Computer
  // is already initialized and running, skip onboarding automatically instead of re-prompting.
  useEffect(() => {
    if (demoMode || embedMode || !osOnboardingOpen || onboardingAutoSkipCheckedRef.current) return;
    onboardingAutoSkipCheckedRef.current = true;
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('onboarding') === '1') return;
    } catch {
      // Ignore URL errors
    }
    let cancelled = false;
    void Promise.all([
      fetch('/api/space').then((r) => (r.ok ? (r.json() as Promise<{ ok?: boolean; initialized?: boolean }>) : null)),
      fetch('/api/status').then((r) =>
        r.ok ? (r.json() as Promise<{ ok?: boolean; vm?: { waylandReady?: boolean } }>) : null,
      ),
    ])
      .then(([space, status]) => {
        if (cancelled) return;
        if (space?.ok && space.initialized && status?.ok && status.vm?.waylandReady) {
          try {
            localStorage.setItem('hi0.onboarding.v1.done', 'true');
          } catch {
            // Ignore storage errors
          }
          setOsOnboardingOpen(false);
        }
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [demoMode, embedMode, osOnboardingOpen]);

  const [customWallpaperUrl, setCustomWallpaperUrl] = useState<string | null>(null);
  const [uploadingWallpaper, setUploadingWallpaper] = useState(false);

  const [controlState, setControlState] = useState<ControlState>('AGENT_CONTROL');
  const [statusReady, setStatusReady] = useState(false);
  const [hubOffline, setHubOffline] = useState(false);
  const [retryingOffline, setRetryingOffline] = useState(false);
  const hubOfflineRef = useRef(false);
  const [controlLocked, setControlLocked] = useState<boolean>(false);
  const [waitingExternalTakeover, setWaitingExternalTakeover] = useState<boolean>(false);
  const lastHumanInputAtRef = useRef<number>(Date.now());
  const [waylandReady, setWaylandReady] = useState(false);
  const [vmRunning, setVmRunning] = useState(false);
  const [bootstrapIssue, setBootstrapIssue] = useState<StageBootstrapIssue | null>(null);
  const [retryingBootstrap, setRetryingBootstrap] = useState(false);
  const [vmResources, setVmResources] = useState<RuntimeResourcesInfo | null>(null);
  const [vmGpu, setVmGpu] = useState<RuntimeGpuInfo | null>(null);
  const [firewallActive, setFirewallActive] = useState(false);
  const [blockedCidrs, setBlockedCidrs] = useState<string[]>([]);
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [apps, setApps] = useState<GuestAppInfo[]>(DEFAULT_GUEST_APPS);

  // Silently check for app updates on boot and surface a macOS-style red badge on Settings (never auto-popup).
  useEffect(() => {
    if (demoMode || embedMode || osOnboardingOpen || updateCheckedOnBootRef.current) {
      return;
    }
    updateCheckedOnBootRef.current = true;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetch('/api/system/update-check')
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
  }, [demoMode, embedMode, osOnboardingOpen]);

  useEffect(() => {
    if (!vmRunning) return;
    if (mcpEmbedMode && !userPickedEmbedThemeRef.current) return;
    if (remoteThemeSyncRef.current) {
      remoteThemeSyncRef.current = false;
      return;
    }
    void fetch('/api/system/theme', {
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

  // First-Party Native System Apps state (产出文件白板, 快速预览, 活动窗口; 终端运行原生 Foot PTY)
  const [focusedNativeApp, setFocusedNativeApp] = useState<NativeAppId | null>(null);
  const [nativeApps, setNativeApps] = useState<Record<NativeAppId, NativeAppWindowState>>({
    files: { id: 'files', open: false, minimized: false, zIndex: 100 },
    preview: { id: 'preview', open: false, minimized: false, zIndex: 100 },
    activity: { id: 'activity', open: false, minimized: false, zIndex: 100 },
  });

  const [quickLookPath, setQuickLookPath] = useState<string | null>(null);
  const [quickLookSiblings, setQuickLookSiblings] = useState<LiveWorkspaceOutput[] | null>(null);
  const quickLookAutoOpenedRef = useRef(false);

  const openNativeApp = useCallback(
    (id: NativeAppId, targetPath?: string | null, previewSiblings?: LiveWorkspaceOutput[]) => {
      wlandRef.current?.input.blur();
      // Global Preview is a lightweight desktop Quick Look overlay — never hijacks Files window
      if (id === 'preview') {
        const cleanTarget = targetPath ? normalizeWorkspaceRel(targetPath) : '';
        if (cleanTarget) {
          quickLookAutoOpenedRef.current = false;
          setQuickLookSiblings(previewSiblings ?? null);
          setQuickLookPath(cleanTarget);
          return;
        }
        const fallbackOutput = recentOutputsRef.current.find((o) => !o.isDirectory);
        if (fallbackOutput) {
          quickLookAutoOpenedRef.current = false;
          setQuickLookSiblings(previewSiblings ?? null);
          setQuickLookPath(normalizeWorkspaceRel(fallbackOutput.path));
          return;
        }
        // Nothing to quick-look yet; fall through to Files app
        id = 'files';
      }
      const z = allocateWindowZ();
      setFocusedNativeApp(id);
      setNativeApps((prev) => ({
        ...prev,
        [id]: {
          ...prev[id],
          open: true,
          minimized: false,
          zIndex: z,
          ...(targetPath !== undefined ? { targetPath } : {}),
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
      [id]: { ...prev[id], open: false, minimized: false },
    }));
    setFocusedNativeApp((curr) => (curr === id ? null : curr));
  }, []);

  const [windows, setWindows] = useState<WindowEntry[]>([]);
  const [agentStageWindowCount, setAgentStageWindowCount] = useState(0);
  const [agentActivity, setAgentActivity] = useState<LocalizableActivitySummary | null>(null);
  const [activityEntries, setActivityEntries] = useState<LiveActivityEntry[]>([]);
  const [liveHierarchies, setLiveHierarchies] = useState<LiveActivityHierarchy[]>([]);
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
  const [activityRequestedTab, setActivityRequestedTab] = useState<{
    tab: 'stream' | 'outputs';
    seq: number;
  } | null>(null);
  const [dockOutputsOpen, setDockOutputsOpen] = useState(false);
  const [actionHighlight, setActionHighlight] = useState<LiveActivityHighlight | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const [takeoverReason, setTakeoverReason] = useState<string | null>(null);
  const [pendingFolderLinks, setPendingFolderLinks] = useState<PendingHostFolderLinkRequest[]>([]);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [launcherCategory, setLauncherCategory] = useState<'all' | UnifiedAppCategory>('all');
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
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsRequestedRoute, setSettingsRequestedRoute] = useState<{
    route: SettingsRouteId;
    seq: number;
  } | null>(null);
  const openSettingsAt = useCallback((route: SettingsRouteId) => {
    setSettingsRequestedRoute((prev) => ({ route, seq: (prev?.seq ?? 0) + 1 }));
    setSettingsOpen(true);
  }, []);
  const [toasts, setToasts] = useState<DesktopNotificationPayload[]>([]);
  const seenLaunchIssuesRef = useRef<Set<string>>(new Set());

  const pushDesktopToast = useCallback(
    (toast: DesktopNotificationPayload, durationMs = 5500) => {
      setToasts((prev) => [...prev.slice(-2), toast]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== toast.id));
      }, durationMs);
    },
    [],
  );
  const [installingId, setInstallingId] = useState<RuntimeAppId | null>(null);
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
  const [agentRevision, setAgentRevision] = useState(0);
  const [onboardingDefaultDir, setOnboardingDefaultDir] = useState<string | null>(null);
  const [hostMcpClients, setHostMcpClients] = useState<HostMcpClientStatus[]>([]);
  const [customAgentUsers, setCustomAgentUsers] = useState<IslandCustomAgentUser[]>([]);
  const [mcpClientsLoaded, setMcpClientsLoaded] = useState(false);
  const [desktopRevealing, setDesktopRevealing] = useState(false);
  const autoConnectPromptedRef = useRef(false);

  // Keep live host MCP client & custom agent connection state synced for the Dynamic Island
  useEffect(() => {
    if (demoMode || embedMode) return;
    let cancelled = false;
    const loadMcpClients = async () => {
      try {
        const res = await fetch('/api/mcp/clients');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          ok?: boolean;
          clients?: HostMcpClientStatus[];
          users?: Array<{
            id: string;
            displayName: string;
            role: 'admin' | 'agent';
            source?: 'builtin' | 'mcp-host' | 'manual';
            enabled: boolean;
            color: string;
            lastSeenAt: number | null;
          }>;
        };
        if (cancelled || !data.ok) return;
        const clients = Array.isArray(data.clients) ? data.clients : [];
        const users = Array.isArray(data.users) ? data.users : [];
        const builtinUserIds = new Set(clients.map((c) => c.userId));
        const customUsers: IslandCustomAgentUser[] = users
          .filter(
            (u) =>
              u.role === 'agent' &&
              u.enabled &&
              !builtinUserIds.has(u.id) &&
              (u.source !== 'mcp-host' || Boolean(u.lastSeenAt)),
          )
          .map((u) => ({
            id: u.id,
            displayName: u.displayName || u.id,
            color: u.color || '#4c95f5',
            enabled: u.enabled,
            connected: Boolean(u.lastSeenAt),
          }));
        setHostMcpClients(clients);
        setCustomAgentUsers(customUsers);
        setMcpClientsLoaded(true);
      } catch {
        // Ignore transient network errors while booting
      }
    };
    void loadMcpClients();
    const timer = window.setInterval(() => void loadMcpClients(), 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [demoMode, embedMode, agentRevision, osOnboardingOpen]);

  const connectedAgentCount = useMemo(
    () =>
      hostMcpClients.filter((c) => c.connected).length +
      customAgentUsers.filter((u) => u.enabled && Boolean(u.connected)).length,
    [hostMcpClients, customAgentUsers],
  );

  const wlandRef = useRef<Wland | null>(null);
  const hostBrowserOpenRef = useRef<(() => Promise<boolean>) | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const handoffAutoRaisedRef = useRef(false);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/status');
      if (!res.ok) return;
      const data = (await res.json()) as StatusResponse;
      if (!data.ok) return;
      setStatusReady(true);
      if (data.demoMode) {
        setDemoMode(true);
        setOsOnboardingOpen(false);
      }
      setControlState(data.control.state);
      setControlLocked(Boolean(data.control.locked));
      setWaitingExternalTakeover(Boolean(data.waitingExternalTakeover));
      setVmRunning(data.vm.vmRunning);
      setWaylandReady(data.vm.waylandReady);
      if (
        !data.demoMode &&
        !embedMode &&
        !settingsOpenRef.current &&
        !data.vm.waylandReady &&
        data.bootstrap?.phase === 'idle' &&
        data.bootstrap?.imagePresent === false
      ) {
        try {
          localStorage.removeItem('hi0.onboarding.v1.done');
        } catch {
          // Ignore storage errors
        }
        setOsOnboardingOpen(true);
      }
      if (
        !data.vm.waylandReady &&
        data.bootstrap &&
        (data.bootstrap.phase === 'error' || data.bootstrap.phase === 'need_container_cli')
      ) {
        setBootstrapIssue({
          phase: data.bootstrap.phase,
          runtimeEngine: data.bootstrap.runtimeEngine,
          error: data.bootstrap.error ?? null,
          errorCode: data.bootstrap.errorCode ?? null,
          containerDownloadUrl: data.bootstrap.containerDownloadUrl,
        });
      } else {
        setBootstrapIssue(null);
      }
      if (data.vm.resources) setVmResources(data.vm.resources);
      if (data.vm.gpu) setVmGpu(data.vm.gpu);
      setFirewallActive(Boolean(data.vm.firewallActive));
      setBlockedCidrs(Array.isArray(data.vm.blockedCidrs) ? data.vm.blockedCidrs : []);
      if (data.vm.workspaceDir) setWorkspaceDir(data.vm.workspaceDir);
      if (Array.isArray(data.vm.apps) && data.vm.apps.length > 0) {
        const hasHostBrowser = data.vm.apps.some((a) => a.id === 'chromium');
        const nextApps = hasHostBrowser
          ? data.vm.apps
          : [DEFAULT_GUEST_APPS[0], ...data.vm.apps];
        setApps(nextApps);
      }
      if (Array.isArray(data.vm.recentLaunchIssues)) {
        for (const issue of data.vm.recentLaunchIssues) {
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
      }
    } catch {
      // Hub booting
    }
  }, [pushDesktopToast, t]);

  const refreshWallpaper = useCallback(async () => {
    try {
      const res = await fetch('/api/wallpaper');
      if (!res.ok) return;
      const data = (await res.json()) as WallpaperResponse;
      if (!data.ok) return;
      const resolvedUrl = data.url ? appendViewerTokenToUrl(data.url) : data.url;
      setCustomWallpaperUrl(resolvedUrl);
      syncCustomWallpaper(resolvedUrl, Boolean(data.hasCustom));
      syncServerWallpaperState(data.state ?? null, {
        customUrl: resolvedUrl,
        hasCustom: Boolean(data.hasCustom),
      });
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    void refreshWallpaper();
    const timer = window.setInterval(() => void refreshStatus(), 2500);
    return () => window.clearInterval(timer);
  }, [refreshStatus, refreshWallpaper]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | null = null;

    const checkSpace = async () => {
      try {
        const res = await fetch('/api/space');
        if (cancelled) return;
        if (!res.ok) return;
        const data = (await res.json()) as SpaceStatusResponse;
        if (cancelled || !data.ok) return;
        if (data.spaceDir) setWorkspaceDir(data.spaceDir);
        if (!data.initialized) {
          setOnboardingDefaultDir(data.defaultSpaceDir || data.spaceDir);
          if (!demoMode && !embedMode) {
            setOsOnboardingOpen(true);
            try {
              localStorage.removeItem('hi0.onboarding.v1.done');
            } catch {
              // Ignore storage errors
            }
          }
        } else {
          setOnboardingDefaultDir(null);
        }
      } catch {
        if (!cancelled) {
          retryTimer = window.setTimeout(() => void checkSpace(), 1500);
        }
      }
    };

    void checkSpace();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;
    let initialConsoleBuildId: string | null = null;
    let pendingBuildReload = false;

    const triggerBuildReloadIfVisible = () => {
      if (cancelled || !pendingBuildReload) return;
      if (document.visibilityState !== 'visible') return;
      pendingBuildReload = false;
      requestAppReload(false);
    };

    const scheduleReconnect = () => {
      if (cancelled || retryTimer !== null) return;
      const delay = Math.min(3000, 700 + attempt * 500);
      attempt += 1;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (cancelled) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const controlQuery = mcpEmbedMode ? `?clientId=${encodeURIComponent(consoleClientId)}` : '';
      const sock = new WebSocket(
        appendViewerTokenToUrl(`${protocol}://${window.location.host}/ws/control${controlQuery}`),
      );
      ws = sock;
      wsRef.current = sock;
      sock.onopen = () => {
        attempt = 0;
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
      };
      sock.onmessage = (event) => {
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
            setControlState(msg.state);
            setControlLocked(Boolean(msg.locked));
            if (msg.state !== 'AWAITING_HUMAN') {
              setTakeoverReason(null);
              setWaitingExternalTakeover(false);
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
              setActionHighlight((prev) =>
                prev?.actionId && prev.actionId === incoming.actionId
                  ? { ...prev, ...incoming }
                  : incoming,
              );
              if (highlightTimerRef.current !== null) {
                window.clearTimeout(highlightTimerRef.current);
              }
              const holdMs = Math.max(1800, (msg.highlight.durationMs ?? 0) + 1200);
              highlightTimerRef.current = window.setTimeout(() => {
                setActionHighlight(null);
                highlightTimerRef.current = null;
              }, holdMs);
            }
          } else if (msg.type === 'action.result') {
            setAgentActivity(null);
          } else if (msg.type === 'takeover.requested') {
            setTakeoverReason(msg.reason);
          } else if (msg.type === 'wallpaper.changed') {
            const resolvedUrl = msg.url ? appendViewerTokenToUrl(msg.url) : msg.url;
            setCustomWallpaperUrl(resolvedUrl);
            syncCustomWallpaper(resolvedUrl, Boolean(msg.hasCustom));
            syncServerWallpaperState(msg.state ?? null, {
              customUrl: resolvedUrl,
              hasCustom: Boolean(msg.hasCustom),
            });
          } else {
            const ext = msg as unknown as {
              type?: string;
              theme?: unknown;
              preference?: unknown;
              locale?: unknown;
            };
            if (ext.type === 'theme.changed') {
              if (!mcpEmbedMode || userPickedEmbedThemeRef.current) {
                const nextPref =
                  ext.preference === 'light' || ext.preference === 'dark' || ext.preference === 'system'
                    ? ext.preference
                    : ext.theme === 'light' || ext.theme === 'dark'
                      ? ext.theme
                      : null;
                if (nextPref) {
                  remoteThemeSyncRef.current = true;
                  setThemePreference(nextPref);
                }
              }
            } else if (ext.type === 'locale.changed') {
              if (ext.locale === 'zh-Hans' || ext.locale === 'en') {
                void setLocale(ext.locale, { persist: false, syncStorage: !mcpEmbedMode });
              }
            }
          }
        } catch {
          // Ignore
        }
      };
      sock.onerror = () => {
        try {
          sock.close();
        } catch {
          // Ignore
        }
      };
      sock.onclose = () => {
        if (wsRef.current === sock) {
          wsRef.current = null;
        }
        if (!cancelled) {
          void fetch('/api/health', { cache: 'no-store' })
            .then((r) => {
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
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
          scheduleReconnect();
        }
      };
    };

    const onWake = () => {
      if (cancelled || document.hidden) return;
      if (pendingBuildReload) {
        triggerBuildReloadIfVisible();
        return;
      }
      if (!wsRef.current || wsRef.current.readyState === WebSocket.CLOSED) {
        if (retryTimer !== null) {
          window.clearTimeout(retryTimer);
          retryTimer = null;
        }
        attempt = 0;
        connect();
      }
    };

    connect();
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onWake);

    return () => {
      cancelled = true;
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onWake);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      wsRef.current = null;
      ws?.close();
    };
  }, [mcpEmbedMode, consoleClientId]);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;

    const connect = () => {
      if (cancelled) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(appendViewerTokenToUrl(`${protocol}://${window.location.host}/ws/activity`));
      ws.onmessage = (event) => {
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
            setActivityEntries(Array.isArray(msg.entries) ? msg.entries : []);
            const incomingOutputs = Array.isArray(msg.recentOutputs) ? msg.recentOutputs : [];
            setRecentOutputs(incomingOutputs);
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
            if (Array.isArray(msg.liveHierarchies)) {
              setLiveHierarchies(msg.liveHierarchies);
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
            setActivityEntries((prev) => [msg.entry, ...prev.filter((e) => e.actionId !== msg.entry.actionId)].slice(0, 500));
            if (msg.liveHierarchy) {
              const incomingH = msg.liveHierarchy;
              setLiveHierarchies((prev) => [incomingH, ...prev.filter((h) => h.traceId !== incomingH.traceId)].slice(0, 12));
            }
            if (msg.entry.client !== 'hi0-builtin') {
              setRecentMcpClients((prev) => [
                { name: msg.entry.client, lastSeenAt: Date.now() },
                ...prev.filter((c) => c.name !== msg.entry.client),
              ].slice(0, 8));
            }
          } else if (msg.type === 'activity.chunk') {
            setActivityEntries((prev) =>
              prev.map((ent) =>
                ent.actionId === msg.actionId
                  ? { ...ent, outputTail: `${ent.outputTail}${msg.chunk}`.slice(-16_000) }
                  : ent,
              ),
            );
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
            setActionHighlight((prev) =>
              prev?.actionId && prev.actionId === incoming.actionId
                ? { ...prev, ...incoming }
                : incoming,
            );
            if (highlightTimerRef.current !== null) {
              window.clearTimeout(highlightTimerRef.current);
            }
            const holdMs = Math.max(1800, (msg.highlight.durationMs ?? 0) + 1200);
            highlightTimerRef.current = window.setTimeout(() => {
              setActionHighlight(null);
              highlightTimerRef.current = null;
            }, holdMs);
          } else if (msg.type === 'activity.done') {
            setActivityEntries((prev) => [
              msg.entry,
              ...prev.filter((e) => e.actionId !== msg.entry.actionId),
            ].slice(0, 500));
            if (msg.liveHierarchy) {
              const incomingH = msg.liveHierarchy;
              setLiveHierarchies((prev) => [incomingH, ...prev.filter((h) => h.traceId !== incomingH.traceId)].slice(0, 12));
            }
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
      };
      ws.onclose = () => {
        if (!cancelled) {
          retryTimer = window.setTimeout(connect, 1500);
        }
      };
    };

    connect();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      ws?.close();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (
        controlState === 'AGENT_CONTROL' ||
        (!demoMode && !embedMode && (onboardingDefaultDir !== null || osOnboardingOpen))
      ) {
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        if (settingsOpen) return;
        ev.preventDefault();
        setLauncherOpen((prev) => !prev);
      } else if (ev.key === 'Escape' && launcherOpen) {
        setLauncherOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [controlState, demoMode, embedMode, launcherOpen, settingsOpen, osOnboardingOpen, onboardingDefaultDir]);

  useEffect(() => {
    if (controlState !== 'AGENT_CONTROL') return;
    setLauncherOpen(false);
    setDockOutputsOpen(false);
    setContextMenu(null);
  }, [controlState]);

  const handoffVisible = isHandoffVisible(controlState);
  const folderApprovalVisible = pendingFolderLinks.length > 0;

  useEffect(() => {
    if (!handoffVisible) {
      handoffAutoRaisedRef.current = false;
      return;
    }
    if (handoffAutoRaisedRef.current) return;
    const targetApp = resolveHandoffTargetApp('chromium');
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
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [launcherOpen]);

  const sendControl = useCallback((cmd: unknown): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(cmd));
      return true;
    }
    return false;
  }, []);

  const handleTakeover = useCallback(
    (locked = true) => {
      lastHumanInputAtRef.current = Date.now();
      setControlState('HUMAN_TAKEOVER');
      setControlLocked(locked);
      const sent = sendControl({ type: 'control.takeover', clientId: consoleClientId, locked });
      if (!sent) {
        void fetch('/api/control/takeover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId: consoleClientId, locked }),
        }).catch(() => null);
      }
    },
    [sendControl, consoleClientId],
  );

  const handleTemporaryTakeover = useCallback(() => {
    handleTakeover(false);
  }, [handleTakeover]);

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
      void fetch('/api/control/handback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: consoleClientId }),
      }).catch(() => null);
    }
  }, [sendControl, consoleClientId]);

  const handlePauseAgent = useCallback(() => {
    setControlState('PAUSED');
    const sent = sendControl({ type: 'control.pause', clientId: consoleClientId });
    if (!sent) {
      void fetch('/api/control/pause', { method: 'POST' }).catch(() => null);
    }
  }, [sendControl, consoleClientId]);

  const handleResumeAgent = useCallback(() => {
    setControlState('AGENT_CONTROL');
    const sent = sendControl({ type: 'control.resume', clientId: consoleClientId });
    if (!sent) {
      void fetch('/api/control/resume', { method: 'POST' }).catch(() => null);
    }
  }, [sendControl, consoleClientId]);

  // Mark workspace outputs as seen whenever the user is actively viewing the Dock outputs stack or Activity window
  useEffect(() => {
    if (dockOutputsOpen || (nativeApps.activity.open && !nativeApps.activity.minimized)) {
      markOutputsSeen(recentOutputs);
    }
  }, [dockOutputsOpen, nativeApps.activity.open, nativeApps.activity.minimized, recentOutputs, markOutputsSeen]);

  // Auto-open Quick Look preview for the primary deliverable when an Agent task finishes
  const prevControlStateForPreviewRef = useRef<ControlState | null>(null);
  const agentRunBaselineRef = useRef<Map<string, number>>(new Map());
  const lastAutoPreviewSigRef = useRef<string | null>(null);
  const controlLockedRef = useRef(controlLocked);
  controlLockedRef.current = controlLocked;
  const quickLookPathRef = useRef(quickLookPath);
  quickLookPathRef.current = quickLookPath;
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;

  useEffect(() => {
    if (!statusReady) return;
    const prev = prevControlStateForPreviewRef.current;
    prevControlStateForPreviewRef.current = controlState;

    const rankPreviewable = (item: Pick<LiveWorkspaceOutput, 'name' | 'kind' | 'path'>): number => {
      if (item.kind === 'studio' || item.path.includes('__studio__/')) return 0;
      const ext = extOfName(item.name);
      if (ext === '.html' || ext === '.htm') return 1;
      if (ACTIVITY_IMAGE_EXTS.has(ext)) return 2;
      if (ext === '.pdf') return 3;
      if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 4;
      if (ext === '.csv' || ext === '.tsv') return 5;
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
        agentRunBaselineRef.current = snapshotOutputs();
      }
      return;
    }

    if (
      prev === 'AGENT_CONTROL' &&
      controlState === 'HUMAN_TAKEOVER' &&
      !controlLockedRef.current &&
      Date.now() - lastHumanInputAtRef.current >= 1500
    ) {
      if (quickLookPathRef.current || settingsOpenRef.current) {
        return;
      }
      const baseline = agentRunBaselineRef.current;
      const candidates = recentOutputsRef.current
        .filter((o) => {
          if (o.isDirectory) return false;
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
    if (demoMode && cleanRel && !workspacePath.trim().endsWith('/')) {
      quickLookAutoOpenedRef.current = false;
      setQuickLookSiblings(null);
      setQuickLookPath(normalizeWorkspaceRel(cleanRel));
      return;
    }
    const cls = classifyWorkspaceFile(cleanRel);
    if (cls.kind === 'video' || cls.kind === 'archive' || cls.kind === 'installer' || cls.kind === 'binary') {
      void openInFinder(cleanRel);
      return;
    }
    if (cls.kind === 'preview' || cls.kind === 'editor' || cls.kind === 'browser') {
      quickLookAutoOpenedRef.current = false;
      setQuickLookSiblings(null);
      setQuickLookPath(normalizeWorkspaceRel(cleanRel));
      return;
    }
    if (!cleanRel || workspacePath.trim().endsWith('/')) {
      void openInFinder(cleanRel.replace(/\/+$/, ''));
      return;
    }
    try {
      const res = await fetch('/api/workspace/open', {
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

  async function launchOrInstallApp(id: RuntimeAppId, options?: { forceContainer?: boolean }) {
    const nativeId = options?.forceContainer ? null : mapRuntimeIdToNativeApp(id);
    if (nativeId) {
      setLauncherOpen(false);
      openNativeApp(nativeId);
      return;
    }

    const entry = apps.find((a) => a.id === id);
    if (entry && !isDesktopGuiApp(entry)) {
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
    if (entry && !entry.installed) {
      if (demoMode) {
        showDemoUnsupported(getDemoCopy(locale).unsupported.storeInstallBody);
        return;
      }
      setInstallingId(id);
      try {
        const res = await fetch('/api/apps/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ app: id }),
        });
        const body = (await res.json().catch(() => ({ ok: false }))) as {
          ok: boolean;
          code?: string;
          error?: string;
        };
        await refreshStatus();
        if (!body.ok) {
          if (demoMode && (res.status === 403 || body.code === 'DEMO_MODE_LOCKED')) {
            showDemoUnsupported(getDemoCopy(locale).unsupported.storeInstallBody);
            return;
          }
          pushDesktopToast({
            id: `install-err-${Date.now()}`,
            title: t('desktop.launch.installFailed', {
              name: entry ? formatAppTitle(entry, locale) : id,
            }),
            body: body.error ?? t('desktop.launch.tryLater'),
            tone: 'warning',
            createdAt: new Date().toISOString(),
          });
          return;
        }
      } finally {
        setInstallingId(null);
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
    } else if (id === 'chromium' && !options?.forceContainer && hostBrowserOpenRef.current) {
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
        const res = await fetch('/api/apps/launch', {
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
          if (demoMode) {
            showDemoUnsupported(getDemoCopy(locale).unsupported.defaultBody);
          } else if (body.code === 'WAYLAND_INCOMPATIBLE') {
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
            pushDesktopToast({
              id: `launch-err-${Date.now()}`,
              title: t('desktop.launch.openFailed', {
                name: entry ? formatAppTitle(entry, locale) : id,
              }),
              body: body.error ?? t('desktop.launch.launchFailed'),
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
      void launchOrInstallApp(item.id);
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
      const res = await fetch(`/api/store/app?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        apps?: GuestAppInfo[];
      };
      if (res.ok && data.ok && Array.isArray(data.apps)) {
        setApps(data.apps);
      } else {
        await refreshStatus();
      }
    } finally {
      setUninstallingAppId(null);
    }
  }

  async function handleWallpaperFile(file: File | undefined) {
    if (!file) return;
    setUploadingWallpaper(true);
    try {
      const res = await fetch('/api/wallpaper', {
        method: 'POST',
        headers: {
          'Content-Type': detectImageMime(file),
        },
        body: file,
      });
      if (!res.ok) return;
      const body = (await res.json()) as WallpaperResponse;
      if (body.ok && body.url) {
        setCustomWallpaperUrl(body.url);
        syncCustomWallpaper(body.url, true);
        void selectWallpaper({ kind: 'custom' });
      }
    } finally {
      setUploadingWallpaper(false);
    }
  }

  async function handleRemoveCustomWallpaper() {
    await fetch('/api/wallpaper', { method: 'DELETE' });
    setCustomWallpaperUrl(null);
    syncCustomWallpaper(null, false);
  }

  async function handleResetVm() {
    setResetting(true);
    try {
      await fetch('/api/session/reset', { method: 'POST' });
      await refreshStatus();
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
        return;
      }
      setWorkspaceDir(result.spaceDir);
      setBootstrapIssue(null);
      setAgentRevision((r) => r + 1);
      if (!waylandReady) {
        void fetch('/api/system/bootstrap/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ forceRetry: true }),
        }).catch(() => null);
      }
      await refreshStatus();
    } catch {
      // Ignore transient service errors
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
    setBootstrapIssue(null);
    try {
      await fetch('/api/system/bootstrap/start', {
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
      const res = await fetch('/api/system/open-external', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      if (res.ok) return;
    } catch {
      // Fallback below
    }
    if (mcpEmbedMode && window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'hi0-mcp-open-url', url }, '*');
        return;
      } catch {
        // Fall through to window.open
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function handleOpenSpaceFinder() {
    await openInFinder();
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

  const dockCatalogApps = useMemo<GuestAppInfo[]>(
    () => [
      ...apps,
      {
        id: '__hi0_activity__',
        title: t('catalog.app.activity'),
        category: 'utility',
        kind: 'catalog',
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
    if (nativeApps.preview.open) ids.add('eog');
    if (nativeApps.activity.open) ids.add('__hi0_activity__');
    return ids;
  }, [
    nativeApps.activity.open,
    nativeApps.preview.open,
  ]);

  const dockItems = useMemo(
    () =>
      computeDockApps(dockCatalogApps, windows, pinnedDockSet, {
        liveWindowsOnly: waylandReady,
        launchingIds,
        openNativeAppIds: openNativeDockIds,
      }),
    [dockCatalogApps, launchingIds, openNativeDockIds, pinnedDockSet, waylandReady, windows],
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
      ev: React.MouseEvent,
      item: GuestAppInfo,
      source: 'launcher' | 'dock',
      anchor?: { x: number; y: number },
    ) => {
      ev.preventDefault();
      ev.stopPropagation();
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
          label: item.installed
            ? isOpen
              ? t('menu.app.switchToWindow')
              : t('common.open')
            : t('menu.app.installAndOpen'),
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
              void launchOrInstallApp(item.id);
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

      if (source === 'launcher' && !item.preinstalled && item.kind !== 'builtin') {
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

      setContextMenu({
        x: anchor?.x ?? ev.clientX,
        y: anchor?.y ?? ev.clientY,
        items,
      });
    },
    [
      closeNativeApp,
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

  const handleDesktopContextMenu = useCallback(
    (ev: React.MouseEvent) => {
      if (controlState === 'AGENT_CONTROL') {
        ev.preventDefault();
        return;
      }
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (
        target?.closest(
          '.hi0-window, .hi0-browser-win, .hi0-nwin, .hi0-menubar, .hi0-dock, .hi0-dock-stack-popover, .hi0-launcher, .hi0-ctx-menu, .hi0-chat-shell, .hi0-chat-fab, .hi0-wallpaper-credit, [role="dialog"]',
        )
      ) {
        return;
      }
      ev.preventDefault();
      setContextMenu({
        x: ev.clientX,
        y: ev.clientY,
        items: [
          {
            type: 'item',
            id: 'wallpaper-next',
            label: t('menu.desktop.nextWallpaper'),
            icon: <Shuffle size={14} aria-hidden="true" />,
            onSelect: () => void nextRandomWallpaper(),
          },
          {
            type: 'item',
            id: 'wallpaper',
            label: t('menu.desktop.wallpaperSettings'),
            icon: <Palette size={14} aria-hidden="true" />,
            onSelect: () => openSettingsAt('appearance'),
          },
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
        ],
      });
    },
    [
      controlState,
      openSettingsAt,
      refreshStatus,
      refreshWallpaper,
      t,
    ],
  );

  const hasOtherCategoryApps = useMemo(() => {
    const installedGui = filterLauncherApps(apps, 'all', '');
    return installedGui.some((app) => resolveUnifiedAppCategory(app) === 'other');
  }, [apps]);

  const launcherCategoryTabs = useMemo(
    () => [
      { id: 'all' as const, label: t('common.all') },
      ...CORE_APP_CATEGORIES.map((cat) => ({
        id: cat.id,
        label: getLocalizedCategoryLabel(cat.id, locale),
      })),
      ...(hasOtherCategoryApps
        ? [{ id: 'other' as const, label: getLocalizedCategoryLabel('other', locale) }]
        : []),
    ],
    [hasOtherCategoryApps, locale, t],
  );

  useEffect(() => {
    if (launcherCategory === 'other' && !hasOtherCategoryApps) {
      setLauncherCategory('all');
    }
  }, [launcherCategory, hasOtherCategoryApps]);

  const filteredCatalog = useMemo(() => {
    const base = filterLauncherApps(apps, 'all', searchQuery);
    const q = searchQuery.trim().toLowerCase();
    const systemEntries: GuestAppInfo[] = [];
    const includeSystem = q.length > 0 || launcherCategory === 'all' || launcherCategory === 'utility';
    if (includeSystem) {
      const activityTitle = t('catalog.app.activity');
      if (
        !q ||
        activityTitle.toLowerCase().includes(q) ||
        'activity 活动 执行流 产物 监控 board 灵动岛'.includes(q)
      ) {
        systemEntries.push({
          id: '__hi0_activity__',
          title: activityTitle,
          category: 'utility',
          kind: 'catalog',
          installed: true,
          preinstalled: true,
          running: nativeApps.activity.open,
          pid: null,
          pinnedInDock: false,
        });
      }
      const settingsTitle = t('catalog.app.settings');
      if (!q || settingsTitle.toLowerCase().includes(q) || '设置 系统设置 settings 偏好 preferences'.includes(q)) {
        systemEntries.push({
          id: '__hi0_settings__',
          title: settingsTitle,
          category: 'utility',
          kind: 'catalog',
          installed: true,
          preinstalled: true,
          running: settingsOpen,
          pid: null,
          pinnedInDock: false,
        });
      }
    }
    if (launcherCategory === 'all' || q) return [...base, ...systemEntries];
    const filtered = base.filter((app) => resolveUnifiedAppCategory(app) === launcherCategory);
    return launcherCategory === 'utility' ? [...filtered, ...systemEntries] : filtered;
  }, [apps, searchQuery, launcherCategory, settingsOpen, nativeApps.activity.open, t]);

  const handleLauncherItemActivate = useCallback(
    (appId: string) => {
      if (controlState === 'AGENT_CONTROL') {
        return;
      }
      if (appId === '__hi0_activity__') {
        setLauncherOpen(false);
        setSearchQuery('');
        openNativeApp('activity');
        return;
      }
      if (appId === '__hi0_settings__') {
        setLauncherOpen(false);
        setSearchQuery('');
        setSettingsOpen(true);
        return;
      }
      void launchOrInstallApp(appId);
    },
    [controlState, launchOrInstallApp, openNativeApp],
  );

  const agentActive = controlState === 'AGENT_CONTROL';
  const runningActivityEntry = useMemo(
    () => activityEntries.find((entry) => entry.status === 'running') ?? null,
    [activityEntries],
  );
  const latestActivityEntry = runningActivityEntry ?? activityEntries[0] ?? null;
  const agentWorking = agentActive;
  const setupModalOpen = !demoMode && !embedMode && (osOnboardingOpen || onboardingDefaultDir !== null);
  const agentStageMode = agentActive && !setupModalOpen;

  // On a brand-new desktop with zero connected agents, gently bloom the Dynamic Island
  // Connect view once after onboarding dissolves so the user immediately sees how to connect.
  useEffect(() => {
    if (
      demoMode ||
      embedMode ||
      setupModalOpen ||
      !mcpClientsLoaded ||
      connectedAgentCount > 0 ||
      activityEntries.length > 0 ||
      recentOutputs.length > 0 ||
      autoConnectPromptedRef.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      autoConnectPromptedRef.current = true;
      setActivityDrawerOpen(true);
    }, 440);
    return () => window.clearTimeout(timer);
  }, [
    demoMode,
    embedMode,
    setupModalOpen,
    mcpClientsLoaded,
    connectedAgentCount,
    activityEntries.length,
    recentOutputs.length,
  ]);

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
        : theme === 'light'
          ? '#1868c4'
          : '#3888f0';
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
  }, [agentActive, latestActivityEntry, runningActivityEntry, actionHighlight?.userColor, agentActivity, agentWorking, theme, locale]);
  const agentRecentSteps = useMemo(
    () =>
      activityEntries.slice(0, 3).map((ent) => ({
        id: ent.actionId,
        userLabel: ent.userDisplayName || ent.client || 'Agent',
        userColor:
          ent.userColor && ent.userColor.toLowerCase() !== '#64748b'
            ? ent.userColor
            : theme === 'light'
              ? '#1868c4'
              : '#3888f0',
        summary: formatActivitySummary(ent, locale),
        status: ent.status,
        elapsedMs: ent.elapsedMs,
      })),
    [activityEntries, theme, locale],
  );

  const handleRetryOffline = useCallback(async () => {
    if (retryingOffline) return;
    setRetryingOffline(true);
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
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

  if (hubOffline) {
    return (
      <>
        <ShellWindowChrome windowsShell={windowsShell} showDragStrip />
        <div className="hi0-hub-offline" role="status" aria-live="polite">
          <div className="hi0-hub-offline__card">
            <span className="hi0-hub-offline__label">{t('hub.offline.title')}</span>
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
        </div>
      </>
    );
  }

  return (
    <div
      className="hi0-desktop-root"
      data-agent-active={agentActive}
      data-agent-stage={agentStageMode}
      data-agent-working={agentWorking}
      data-fullscreen={Boolean(fullscreenWindow)}
      data-revealing={desktopRevealing ? 'true' : undefined}
      style={
        activeAgentIdentity?.color
          ? ({ '--hi0-agent-accent': activeAgentIdentity.color } as React.CSSProperties)
          : undefined
      }
      onContextMenu={handleDesktopContextMenu}
    >
      {/* Layer 0: Offline-First Photography / Atmospheric Wallpaper + Subtle Photographer Credit */}
      <WallpaperLayer theme={theme} />
      <div className="hi0-wallpaper-scrim" aria-hidden="true" />
      <WallpaperCredit />

      {/* Layer 1: Live Transparent Rootless Wayland Workspace */}
      <WlandStage
        waylandReady={waylandReady}
        controlState={controlState}
        clientId={consoleClientId}
        bootstrapIssue={bootstrapIssue}
        retryingBootstrap={retryingBootstrap}
        onRetryBootstrap={() => void handleRetryBootstrapFromStage()}
        onChooseSpaceFolder={() => {
          if (typeof window.hi0Native?.pickFolder === 'function') {
            void handleChangeSpaceDir();
          } else {
            setSettingsRequestedRoute((prev) => ({ route: 'general', seq: (prev?.seq ?? 0) + 1 }));
            setSettingsOpen(true);
            void handleChangeSpaceDir();
          }
        }}
        onOpenExternalUrl={(url) => void handleOpenExternalUrl(url)}
        apps={apps}
        agentBusy={false}
        agentIdentity={activeAgentIdentity}
        agentRecentSteps={agentRecentSteps}
        actionHighlight={actionHighlight}
        nativeFocused={focusedNativeApp !== null}
        allocateWindowZ={allocateWindowZ}
        getTopWindowZ={getTopWindowZ}
        onWaylandWindowFocus={() => setFocusedNativeApp(null)}
        onCapsuleAction={(payload: CapsuleActionPayload) => {
          if (payload.mode === 'takeover' && controlState === 'AWAITING_HUMAN') {
            handleLockHuman();
          }
        }}
        onOpenActivity={() => setActivityDrawerOpen(true)}
        onAgentStageCountChange={setAgentStageWindowCount}
        onWlandReady={(wl) => {
          wlandRef.current = wl;
        }}
        onHostBrowserOpenReady={(openHostBrowser) => {
          hostBrowserOpenRef.current = openHostBrowser;
        }}
        onWindowsChange={(list) => {
          setWindows(list);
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
        }}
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
              />
            ) : null}

            <HostFolderApprovalBanner
              pending={pendingFolderLinks}
              externalClient={recentExternalClient}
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

      {/* Full-viewport interaction shield during AGENT_CONTROL: only Dynamic Island (takeover) responds */}
      {agentActive ? (
        <div
          className="hi0-agent-control-shield"
          aria-hidden="true"
          onPointerDown={(ev) => {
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
        />
      ) : null}

      {/* Invisible native top drag strip + always-on Windows caption controls + Centered Floating Status Capsule */}
      <ShellWindowChrome
        windowsShell={windowsShell}
        showDragStrip={!fullscreenWindow && !setupModalOpen}
      />

      {!folderApprovalVisible && !fullscreenWindow && !setupModalOpen ? (
        <>
          <AgentActivityDrawer
            demoMode={demoMode}
            handoffActive={handoffVisible}
            open={activityDrawerOpen}
            onOpenChange={setActivityDrawerOpen}
            requestedTab={activityRequestedTab}
            controlState={controlState}
            controlLocked={controlLocked}
            agentStageActive={agentStageMode}
            entries={activityEntries}
            liveHierarchies={liveHierarchies}
            recentOutputs={recentOutputs}
            unseenOutputsCount={unseenOutputsCount}
            recentClientCount={recentMcpClients.length}
            mcpClientsLoaded={mcpClientsLoaded}
            connectedAgentCount={connectedAgentCount}
            hostMcpClients={hostMcpClients}
            customAgentUsers={customAgentUsers}
            onAgentChanged={() => setAgentRevision((r) => r + 1)}
            blockedNotice={blockedNotice}
            onDismissBlocked={() => setBlockedNotice(null)}
            onHandback={handleHandback}
            onLockHuman={handleLockHuman}
            onUnlockHuman={handleUnlockHuman}
            onPauseAgent={handlePauseAgent}
            onResumeAgent={handleResumeAgent}
            onOpenOutput={(path) => void handleOpenWorkspaceOutput(path)}
            onRenamedSession={(traceId, nextTitle) => {
              setLiveHierarchies((prev) =>
                prev.map((h) => (h.traceId === traceId ? { ...h, traceTitle: nextTitle } : h)),
              );
            }}
            onViewOutputs={() => markOutputsSeen()}
            onExpandWindow={(initialView) => {
              setActivityDrawerOpen(false);
              if (initialView === 'gallery') {
                openNativeApp('files', 'out');
              } else {
                openNativeApp('activity');
              }
            }}
            toasts={toasts}
            onDismissToast={(id) => setToasts((prev) => prev.filter((item) => item.id !== id))}
          />
        </>
      ) : null}

      {/* Fallback quiet activity pill only when activity drawer has no entries yet */}
      {!handoffVisible && !folderApprovalVisible && agentActivity && activityEntries.length === 0 ? (
        <div className="hi0-stage-pill" role="status">
          <span className="hi0-pill-dot hi0-pill-dot--agent" />
          <span>{formatActivitySummary(agentActivity, locale)}</span>
        </div>
      ) : null}

      {/* Fullscreen Top Edge Exit Bar & Bottom Dock Reveal Sensor */}
      {fullscreenWindow ? (
        <>
          <div
            className="hi0-fs-exit-zone"
            data-visible={fsBarPeek}
            onMouseEnter={() => setFsBarPeek(true)}
            onMouseLeave={() => setFsBarPeek(false)}
          >
            <div className="hi0-fs-exit-pill">
              <span className="hi0-fs-exit-pill__title">
                {fullscreenWindow.title || fullscreenWindow.appId || t('desktop.fullscreen.fallbackTitle')}
              </span>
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
          <div
            className="hi0-dock-reveal-zone"
            aria-hidden="true"
            onMouseEnter={() => setDockPeek(true)}
          />
        </>
      ) : null}

      {/* Layer 3: Centered Glass Bottom Dock (Quiet Native macOS feel; auto-hidden during Agent Stage) */}
      {(() => {
        const dockHidden = agentStageMode || (Boolean(fullscreenWindow) && !dockPeek);
        return (
      <nav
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
      >
        {/* Section 1 (Left): Pinned Apps — Launchpad, Core & User-Pinned Apps, Store, Settings */}
        <Tooltip content={t('dock.launchpad')}>
          <button
            type="button"
            className="hi0-dock__item"
            data-active={launcherOpen}
            aria-label={t('dock.launchpad')}
            aria-expanded={launcherOpen}
            onClick={() => setLauncherOpen((prev) => !prev)}
          >
            <SystemLauncherIcon size={34} />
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
          const isInstalling = installingId === item.id;
          const isLaunching = launchingIds.has(item.id) && !isOpen;
          const title = formatAppTitle(item, locale);

          return (
            <Tooltip key={item.id} content={title}>
              <button
                type="button"
                className="hi0-dock__item"
                data-app={item.id}
                data-kind={item.kind ?? 'catalog'}
                data-open={isOpen}
                data-focused={isFocused}
                data-launching={isLaunching}
                disabled={isInstalling}
                aria-label={title}
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={() => handleDockAppClick(item)}
                onContextMenu={(ev) => openAppContextMenu(ev, item, 'dock')}
              >
                {isInstalling ? (
                  <LoaderCircle size={20} className="hi0-spin" aria-hidden="true" />
                ) : (
                  <AppIcon app={item} size={34} />
                )}
                <span className="hi0-dock__dot" data-open={isOpen} aria-hidden="true" />
              </button>
            </Tooltip>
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
            aria-label={t('catalog.app.settings')}
            onClick={() => {
              if (!settingsOpen && hasUpdateAvailable) {
                setSettingsRequestedRoute({ route: 'general', seq: Date.now() });
              }
              setSettingsOpen((prev) => !prev);
            }}
          >
            <SystemSettingsIcon size={34} />
            {hasUpdateAvailable ? (
              <span className="hi0-dock__badge" aria-hidden="true">
                1
              </span>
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
          const isInstalling = installingId === item.id;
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
                  data-kind={item.kind ?? 'catalog'}
                  data-open={isOpen}
                  data-focused={isFocused}
                  data-launching={isLaunching}
                  disabled={isInstalling || exiting}
                  aria-label={title}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => handleDockAppClick(item)}
                  onContextMenu={(ev) => openAppContextMenu(ev, item, 'dock')}
                >
                  {isInstalling ? (
                    <LoaderCircle size={20} className="hi0-spin" aria-hidden="true" />
                  ) : (
                    <AppIcon app={item} size={34} />
                  )}
                  <span className="hi0-dock__dot" data-open={isOpen} aria-hidden="true" />
                </button>
              </Tooltip>
            </span>
          );
        })}

        {/* Section 3 (Right): Stacks (Workspace Outputs Stack) */}
        <span className="hi0-dock__sep" aria-hidden="true" />

        <DockOutputsStack
          open={dockOutputsOpen}
          windowOpen={nativeApps.files.open}
          onOpenChange={setDockOutputsOpen}
          outputs={recentOutputs}
          unseenCount={unseenOutputsCount}
          onOpenOutput={(path) => void handleOpenWorkspaceOutput(path)}
          onOpenFinder={demoMode ? undefined : () => void handleOpenSpaceFinder()}
          onViewAllOutputs={() => {
            setDockOutputsOpen(false);
            setActivityDrawerOpen(false);
            openNativeApp('files', 'out');
          }}
        />
      </nav>
        );
      })()}

      {/* Layer 4: Frosted Glass Applications Launchpad */}
      {launcherOpen ? (
        <div
          className="hi0-launcher"
          role="dialog"
          aria-modal="true"
          aria-label={t('dock.launchpad')}
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) {
              setLauncherOpen(false);
            }
          }}
        >
          <div className="hi0-launcher__sheet">
            <div className="hi0-launcher__header">
              <form
                className="hi0-launcher__spotlight-row"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  if (filteredCatalog.length > 0) {
                    handleLauncherItemActivate(filteredCatalog[0].id);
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

            {!searchQuery.trim() ? (
              <LayoutGroup id="hi0-launcher-cats">
                <div className="hi0-launcher__cats" role="tablist" aria-label={t('desktop.launcher.categoriesAria')}>
                  {launcherCategoryTabs.map((cat) => {
                    const isActive = launcherCategory === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        className="hi0-launcher__cat-pill"
                        data-active={isActive}
                        onClick={() => setLauncherCategory(cat.id)}
                      >
                        {isActive ? (
                          <motion.span
                            layoutId="hi0-launcher-cat-thumb"
                            className="hi0-launcher__cat-thumb"
                            transition={{ type: 'spring', stiffness: 460, damping: 34, mass: 0.72 }}
                            aria-hidden="true"
                          />
                        ) : null}
                        <span className="hi0-launcher__cat-label">{cat.label}</span>
                      </button>
                    );
                  })}
                </div>
              </LayoutGroup>
            ) : null}

            <MacScrollArea className="hi0-launcher__scroll">
              {filteredCatalog.length === 0 && searchQuery.trim() ? (
                <div className="hi0-launcher__empty">
                  <EmptyState
                    title={t('desktop.launcher.noMatchTitle')}
                    icon={<Search size={20} />}
                  />
                </div>
              ) : filteredCatalog.length === 0 ? (
                <div className="hi0-launcher__empty-text">{t('desktop.launcher.emptyCategory')}</div>
              ) : (
                <div className="hi0-launcher__grid-wrap">
                  {(() => {
                    const renderTile = (item: GuestAppInfo, showInstallBadge: boolean) => {
                      const isBuiltinModal =
                        item.id === '__hi0_activity__' ||
                        item.id === '__hi0_settings__';
                      const installed = item.installed;
                      const isRunning =
                        item.running ||
                        (!isBuiltinModal && findMatchingWindows(windows, item).length > 0);
                      const isInstalling = !isBuiltinModal && installingId === item.id;
                      const title = isBuiltinModal ? (item.title ?? item.id) : formatAppTitle(item, locale);
                      return (
                        <div key={item.id} className="hi0-launcher__tile-wrap" data-app={item.id}>
                          <button
                            type="button"
                            className="hi0-launcher__tile"
                            data-app={item.id}
                            data-installed={installed}
                            data-running={isRunning}
                            disabled={isInstalling}
                            onClick={() => handleLauncherItemActivate(item.id)}
                            onContextMenu={(ev) => {
                              if (!isBuiltinModal) openAppContextMenu(ev, item, 'launcher');
                            }}
                          >
                            <span className="hi0-launcher__icon">
                              {isInstalling ? (
                                <LoaderCircle size={24} className="hi0-spin" aria-hidden="true" />
                              ) : (
                                <AppIcon app={item} size={60} />
                              )}
                              {showInstallBadge && !installed && !isInstalling ? (
                                <span
                                  className="hi0-launcher__badge"
                                  aria-label={t('desktop.launcher.installOnDemandAria')}
                                >
                                  <Download size={10} aria-hidden="true" />
                                </span>
                              ) : null}
                            </span>
                            <span className="hi0-launcher__name">{title}</span>
                            {isRunning ? <span className="hi0-launcher__dot" aria-hidden="true" /> : null}
                          </button>

                          {!isBuiltinModal && !isInstalling ? (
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

                    if (launcherCategory === 'all' && !searchQuery.trim() && filteredCatalog.length > 6) {
                      return (
                        <>
                          <div className="hi0-launcher__grid">
                            {filteredCatalog.slice(0, 6).map((item) => renderTile(item, false))}
                          </div>
                          <div className="hi0-launcher__divider" aria-hidden="true" />
                          <div className="hi0-launcher__grid">
                            {filteredCatalog.slice(6).map((item) => renderTile(item, false))}
                          </div>
                        </>
                      );
                    }
                    return (
                      <div className="hi0-launcher__grid">
                        {filteredCatalog.map((item) => renderTile(item, true))}
                      </div>
                    );
                  })()}
                </div>
              )}
            </MacScrollArea>
          </div>
        </div>
      ) : null}

      {/* First-Party Native System Apps (Outputs Board, Quick Look Preview, Activity) */}
      <NativeAppManager
        demoMode={demoMode}
        windows={nativeApps}
        focusedId={focusedNativeApp}
        apps={apps}
        recentOutputs={recentOutputs}
        activityEntries={activityEntries}
        liveHierarchies={liveHierarchies}
        vmResources={vmResources}
        vmGpu={vmGpu}
        resetting={resetting}
        onResetVm={() => void handleResetVm()}
        agentRevision={agentRevision}
        onAgentChanged={() => setAgentRevision((r) => r + 1)}
        agentControlActive={agentActive}
        theme={theme}
        onThemeChange={handleUserThemePreferenceChange}
        onOpenSettings={() => setSettingsOpen(true)}
        onFocus={focusNativeApp}
        onMinimize={minimizeNativeApp}
        onClose={closeNativeApp}
        onOpenFileInApp={(appId, relPath, siblings) => openNativeApp(appId, relPath, siblings)}
        onOpenOutput={(path) => void handleOpenWorkspaceOutput(path)}
      />

      {/* Lightweight Desktop Quick Look Overlay (the single unified preview across Hi0) */}
      <SpaceQuickLookOverlay
        filePath={quickLookPath}
        recentOutputs={quickLookSiblings ?? recentOutputs}
        demoMode={demoMode}
        onClose={() => {
          quickLookAutoOpenedRef.current = false;
          setQuickLookPath(null);
          setQuickLookSiblings(null);
        }}
        onSelectPath={(rel) => {
          quickLookAutoOpenedRef.current = false;
          setQuickLookPath(rel);
        }}
      />

      {/* System Settings Window (General + Appearance & Wallpaper) */}
      {settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsModal
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            requestedRoute={settingsRequestedRoute}
            demoMode={demoMode}
            theme={theme}
            themePreference={themePreference}
            onThemeChange={handleUserThemePreferenceChange}
            onThemePreferenceChange={handleUserThemePreferenceChange}
            customWallpaperUrl={customWallpaperUrl}
            uploadingWallpaper={uploadingWallpaper}
            onUploadWallpaper={(file) => void handleWallpaperFile(file)}
            onRemoveCustomWallpaper={() => void handleRemoveCustomWallpaper()}
            resetting={resetting}
            onResetVm={() => void handleResetVm()}
            workspaceDir={workspaceDir}
            firewallActive={firewallActive}
            blockedCidrs={blockedCidrs}
            onOpenSpaceFinder={() => void handleOpenSpaceFinder()}
            onChangeSpaceDir={() => void handleChangeSpaceDir()}
            onOpenMcp={() => {
              setSettingsOpen(false);
              openNativeApp('activity', 'mcp');
            }}
            onOpenResources={() => {
              setSettingsOpen(false);
              openNativeApp('activity', 'resources');
            }}
            initialUpdateInfo={updateInfo}
            onUpdateInfoChange={setUpdateInfo}
            onUninstalled={({ removedRuntime, removedAppData }) => {
              setSettingsOpen(false);
              autoConnectPromptedRef.current = false;
              setAgentRevision((r) => r + 1);
              if (removedRuntime || removedAppData) {
                try {
                  localStorage.removeItem('hi0.onboarding.v1.done');
                } catch {
                  // Ignore storage errors
                }
                setWorkspaceDir('');
                setWindows([]);
                setOnboardingDefaultDir('');
                setOsOnboardingOpen(true);
                void fetch('/api/space')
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
        </Suspense>
      ) : null}

      {setupModalOpen ? (
        <Suspense fallback={null}>
          <Hi0Onboarding
            open
            workspaceDir={workspaceDir}
            defaultSpaceDir={onboardingDefaultDir}
            spaceInitialized={onboardingDefaultDir === null}
            onSpaceInitialized={(dir) => {
              setOnboardingDefaultDir(null);
              setWorkspaceDir(dir);
              setAgentRevision((r) => r + 1);
              void refreshStatus();
            }}
            onAgentChanged={() => {
              setAgentRevision((r) => r + 1);
            }}
            onComplete={() => {
              try {
                localStorage.setItem('hi0.onboarding.v1.done', 'true');
              } catch {
                // Ignore
              }
              setDesktopRevealing(true);
              window.setTimeout(() => setDesktopRevealing(false), 640);
              setOsOnboardingOpen(false);
              setAgentRevision((r) => r + 1);
              void refreshStatus();
            }}
            onClose={() => {
              setOsOnboardingOpen(false);
              void refreshStatus();
            }}
          />
        </Suspense>
      ) : null}

      {demoMode ? (
        <DemoUnsupportedModal
          open={demoUnsupported.open}
          reason={demoUnsupported.reason}
          onClose={() => setDemoUnsupported({ open: false, reason: null })}
        />
      ) : null}

      <SystemContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />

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
                  setPinnedDockIds((prev) => {
                    const next = prev.filter((id) => id !== targetId);
                    try {
                      localStorage.setItem('hi0.dock.pinned', JSON.stringify(next));
                    } catch {
                      // Ignore
                    }
                    return next;
                  });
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
  );
}
