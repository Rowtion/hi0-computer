import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  Folder,
  Globe,
  LayoutGrid,
  Link2,
  Lock,
  Maximize2,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { AppIcon } from '../AppIcon';
import { t, useI18n } from '../i18n';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import type {
  HostBrowserDownloadNotice,
  HostBrowserUnavailableReason,
} from './HostBrowserViewport';
import {
  SPATIAL_DELIVERABLE_CARD_ID,
  useLiveCanvasActivity,
  type SpatialDeliverableItem,
} from '../managed-agent/spatial-deliverable-store';
import { SpatialDeliverableCard } from './SpatialDeliverableCard';
import {
  computeSpatialCanvasLayout,
  computeSpatialWorkArea,
  computeSpotlightCanvasLayout,
  isCameraAtFitAll,
  matchBrowserTabBySourceUrl,
  panSpatialCamera,
  resolveOptimalSafeInsetsForObstacle,
  SPATIAL_MAX_ZOOM,
  SPATIAL_MIN_ZOOM,
  SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
  SPATIAL_WINDOW_BODY_HEIGHT,
  SPATIAL_WINDOW_BODY_WIDTH,
  zoomSpatialCameraAtPoint,
  type MatchBrowserTabOptions,
  type SpatialCanvasCamera,
  type SpatialCanvasLayout,
  type SpatialSafeInsets,
  type SpatialWindowPlacement,
  type ViewportObstacleBox,
} from './spatial-browser-canvas';
import './hi0-browser.css';

export {
  computeSpatialCanvasLayout,
  computeSpatialWorkArea,
  computeSpotlightCanvasLayout,
  isCameraAtFitAll,
  matchBrowserTabBySourceUrl,
  panSpatialCamera,
  resolveOptimalSafeInsetsForObstacle,
  SPATIAL_MAX_ZOOM,
  SPATIAL_MIN_ZOOM,
  SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
  SPATIAL_WINDOW_BODY_HEIGHT,
  SPATIAL_WINDOW_BODY_WIDTH,
  zoomSpatialCameraAtPoint,
  type MatchBrowserTabOptions,
  type SpatialCanvasCamera,
  type SpatialCanvasLayout,
  type SpatialSafeInsets,
  type SpatialWindowPlacement,
  type ViewportObstacleBox,
};

export interface BrowserTabItem {
  id: string;
  appId: string;
  targetId?: string | null;
  title: string;
  url: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
  snapshotSeq?: number;
}

export type BrowserStageLayoutMode = 'overview' | 'single' | 'strip';

export function resolveEffectiveBrowserLayoutMode(
  tabCount: number,
  preferred?: BrowserStageLayoutMode | null,
  hasDeliverableCard = false,
): 'overview' | 'single' {
  const safeTabCount = Number.isFinite(tabCount) && tabCount > 0 ? Math.floor(tabCount) : 0;
  const totalCanvasCards = safeTabCount + (hasDeliverableCard ? 1 : 0);
  if (hasDeliverableCard && safeTabCount === 0) {
    return 'overview';
  }
  if (totalCanvasCards <= 1) {
    return 'single';
  }
  if (preferred === 'single') {
    return 'single';
  }
  return 'overview';
}

export function buildBrowserTabSnapshotUrl(
  tab: Pick<BrowserTabItem, 'id' | 'targetId' | 'snapshotSeq'>,
): string {
  const target = (tab.targetId || tab.id || '').trim();
  const seq =
    typeof tab.snapshotSeq === 'number' && Number.isFinite(tab.snapshotSeq) && tab.snapshotSeq >= 0
      ? Math.floor(tab.snapshotSeq)
      : 0;
  return appendViewerTokenToUrl(
    `/api/browser/tabs/snapshot?id=${encodeURIComponent(target)}&v=${seq}`,
  );
}

export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserContextMenuState {
  clientX: number;
  clientY: number;
  linkUrl?: string;
  selectionText?: string;
  isEditable?: boolean;
}

export type BrowserHistoryAction = 'back' | 'forward' | 'reload' | 'stop';

export interface Hi0BrowserWindowProps {
  tabs: BrowserTabItem[];
  activeTabId: string | null;
  rect: BrowserRect;
  maximized: boolean;
  focused: boolean;
  agentControlActive?: boolean;
  zIndex: number;
  lastDownload?: HostBrowserDownloadNotice | null;
  contextMenu?: BrowserContextMenuState | null;
  onDismissContextMenu?: () => void;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  viewportSlot?: React.ReactNode;
  viewportOverlay?: React.ReactNode;
  navigationError?: string | null;
  onDismissNavigationError?: () => void;
  unavailableReason?: HostBrowserUnavailableReason | null;
  onRetryAvailability?: () => void;
  onOpenExternalUrl?: (url: string) => void;
  onFocus: () => void;
  onRectChange: (next: BrowserRect) => void;
  onToggleMaximize: () => void;
  onMinimize: () => void;
  onCloseAll: () => void;
  onSelectTab: (tabId: string) => void;
  onNewTab: (url?: string) => void;
  onCloseTab: (tabId: string) => void;
  onReopenClosedTab?: () => void;
  onNavigate: (tabId: string, url: string) => void;
  onHistory: (tabId: string, action: BrowserHistoryAction) => void;
  preferredLayoutMode?: BrowserStageLayoutMode | null;
  onPreferredLayoutModeChange?: (mode: BrowserStageLayoutMode) => void;
  /** Unobstructed stage safe insets (e.g. when the Spirit Orb voice/output surface is expanded). */
  canvasSafeInsets?: Partial<SpatialSafeInsets> | null;
  /** Optional hovered URL from the voice/output surface to highlight the matching real window card. */
  highlightedSourceUrl?: string | null;
  /** Optional co-equal Intelligent UI (`hi0-ui`) deliverable card tiled directly on the Spatial Canvas. */
  spatialDeliverable?: SpatialDeliverableItem | null;
  onDismissSpatialDeliverable?: (outputId?: string) => void;
  onOpenDeliverableSourceUrl?: (url: string) => void;
}

const DEDICATED_PREVIEW_PATH_RE = /^\/preview\/[^/]+\/(.+)$/;
const LEGACY_SPACE_PREVIEW_PATH_RE = /^\/api\/space-preview\/[^/]+\/(.+)$/;
const NEW_TAB_PATH_RE = /^\/new-tab\/?$/;
const DEV_PORT_PROXY_HOST_RE = /^(\d+)\.hi0\.localhost$/i;
const NAMED_DEV_PORT_PROXY_HOST_RE = /^([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)\.hi0\.localhost$/i;

const HOST_BROWSER_INSTALL_OPTIONS = [
  { id: 'chrome', label: 'Google Chrome', url: 'https://www.google.com/chrome/' },
  { id: 'edge', label: 'Microsoft Edge', url: 'https://www.microsoft.com/edge' },
  { id: 'brave', label: 'Brave', url: 'https://brave.com/download/' },
] as const;

export function isNewTabBrowserUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  try {
    const u = new URL(rawUrl);
    if (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      NEW_TAB_PATH_RE.test(u.pathname)
    ) {
      return true;
    }
  } catch {
    // Non-URL string
  }
  return false;
}

export function splitDisplayUrl(rawUrl: string): {
  host: string;
  path: string;
  editable: string;
  kind: 'new-tab' | 'https' | 'http' | 'workspace' | 'localhost' | 'file' | 'other';
} {
  if (!rawUrl || rawUrl === 'about:blank') {
    return { host: t('browser.newTab'), path: '', editable: '', kind: 'new-tab' };
  }
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'file:') {
      const parts = u.pathname.split('/').filter(Boolean);
      return {
        host: parts[parts.length - 1] || t('browser.localFile'),
        path: parts.length > 1 ? `/${parts.slice(0, -1).join('/')}` : '',
        editable: rawUrl,
        kind: 'file',
      };
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        if (NEW_TAB_PATH_RE.test(u.pathname)) {
          return { host: t('browser.newTab'), path: '', editable: '', kind: 'new-tab' };
        }
        const previewMatch =
          u.pathname.match(DEDICATED_PREVIEW_PATH_RE) ??
          u.pathname.match(LEGACY_SPACE_PREVIEW_PATH_RE);
        if (previewMatch) {
          let decodedRel = previewMatch[1];
          try {
            decodedRel = decodeURIComponent(decodedRel);
          } catch {
            // Preserve raw relative segment if malformed escape
          }
          const cleanRel = decodedRel.replace(/^\/+/, '');
          const suffix = `${u.search}${u.hash}`;
          const displayPath = cleanRel ? `/${cleanRel}${suffix}` : suffix;
          // Never expose preview bearer tokens in omnibar text, hover title, or editable draft
          return {
            host: 'workspace',
            path: displayPath,
            editable: cleanRel ? `/workspace/${cleanRel}` : '/workspace',
            kind: 'workspace',
          };
        }
      }

      const devPortMatch = u.hostname.match(DEV_PORT_PROXY_HOST_RE);
      if (devPortMatch) {
        const port = devPortMatch[1];
        const cleanPath = `${u.pathname === '/' ? '' : u.pathname}${u.search}`.replace(/^\/+/, '');
        let decodedPath = cleanPath;
        try {
          decodedPath = decodeURIComponent(cleanPath);
        } catch {
          // Preserve raw segment if malformed escape
        }
        const editablePath = `${u.pathname === '/' ? '' : u.pathname}${u.search}${u.hash}`;
        return {
          host: `localhost:${port}`,
          path: decodedPath ? `/${decodedPath}` : '',
          editable: `http://localhost:${port}${editablePath}`,
          kind: 'localhost',
        };
      }

      const namedDevPortMatch = u.hostname.match(NAMED_DEV_PORT_PROXY_HOST_RE);
      if (namedDevPortMatch) {
        const aliasHost = `${namedDevPortMatch[1].toLowerCase()}.hi0.localhost`;
        const cleanPath = `${u.pathname === '/' ? '' : u.pathname}${u.search}`.replace(/^\/+/, '');
        let decodedPath = cleanPath;
        try {
          decodedPath = decodeURIComponent(cleanPath);
        } catch {
          // Preserve raw segment if malformed escape
        }
        return {
          host: aliasHost,
          path: decodedPath ? `/${decodedPath}` : '',
          editable: rawUrl,
          kind: 'localhost',
        };
      }
    }

    const host = u.hostname.replace(/^www\./, '');
    const portSuffix = u.port ? `:${u.port}` : '';
    const cleanPath = `${u.pathname === '/' ? '' : u.pathname}${u.search}`.replace(/^\/+/, '');
    let decodedCleanPath = cleanPath;
    try {
      decodedCleanPath = decodeURIComponent(cleanPath);
    } catch {
      // Preserve raw path
    }
    return {
      host: `${host}${portSuffix}` || rawUrl,
      path: decodedCleanPath ? `/${decodedCleanPath}` : '',
      editable: rawUrl,
      kind: u.protocol === 'https:' ? 'https' : 'http',
    };
  } catch {
    return { host: rawUrl, path: '', editable: rawUrl, kind: 'other' };
  }
}

function faviconUrlFor(rawUrl: string): string | null {
  if (!rawUrl || rawUrl === 'about:blank') {
    return null;
  }
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname.endsWith('.hi0.localhost') ||
      u.hostname === 'hi0.localhost'
    ) {
      return null;
    }
    return appendViewerTokenToUrl(`/api/browser/favicon?host=${encodeURIComponent(u.hostname)}`);
  } catch {
    return null;
  }
}

function TabFavicon({
  url,
  loading = false,
  size = 13,
}: {
  url: string;
  loading?: boolean;
  size?: number;
}) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
  const src = faviconUrlFor(url);

  useEffect(() => {
    setStatus('loading');
  }, [src]);

  if (loading) {
    return (
      <span className="hi0-browser-tab-icon" aria-hidden="true">
        <span className="hi0-browser-tab-spinner" />
      </span>
    );
  }

  if (!src || status === 'error') {
    return (
      <span className="hi0-browser-tab-icon" aria-hidden="true">
        <Globe size={size} strokeWidth={1.8} />
      </span>
    );
  }
  return (
    <span className="hi0-browser-tab-icon" aria-hidden="true">
      {status !== 'loaded' && <Globe size={size} strokeWidth={1.8} />}
      <img
        src={src}
        alt=""
        style={status === 'loaded' ? undefined : { display: 'none' }}
        onLoad={() => setStatus('loaded')}
        onError={() => setStatus('error')}
      />
    </span>
  );
}

function OmnibarLeadIcon({ kind }: { kind: ReturnType<typeof splitDisplayUrl>['kind'] }) {
  switch (kind) {
    case 'new-tab':
      return <Search size={12} strokeWidth={1.9} />;
    case 'https':
      return <Lock size={11.5} strokeWidth={1.9} />;
    case 'workspace':
      return <Folder size={12} strokeWidth={1.85} />;
    case 'localhost':
      return <Terminal size={12} strokeWidth={1.85} />;
    default:
      return <Globe size={12} strokeWidth={1.85} />;
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function isImeConfirmKey(ev: React.KeyboardEvent): boolean {
  return ev.nativeEvent.isComposing || ev.keyCode === 229;
}

function NiriColumnPreview({
  tab,
  tabLabel,
  hostLabel,
  isNewTabUrl,
}: {
  tab: BrowserTabItem;
  tabLabel: string;
  hostLabel: string;
  isNewTabUrl: boolean;
}) {
  const { t } = useI18n();
  const seq = tab.snapshotSeq ?? 0;
  const [retrySeqZero, setRetrySeqZero] = useState(0);
  useEffect(() => {
    setRetrySeqZero(0);
  }, [tab.id, tab.targetId, tab.url, seq]);

  const snapshotKey = `${tab.targetId || tab.id}:${seq}:${retrySeqZero}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  useEffect(() => {
    if (seq !== 0 || retrySeqZero >= 1 || failedKey !== snapshotKey || isNewTabUrl) {
      return;
    }
    const timer = window.setTimeout(() => {
      setRetrySeqZero(1);
    }, 1_100);
    return () => window.clearTimeout(timer);
  }, [failedKey, isNewTabUrl, retrySeqZero, seq, snapshotKey]);

  const canAttemptSnapshot = !isNewTabUrl && failedKey !== snapshotKey && (seq > 0 || !tab.loading);
  const baseSrc = canAttemptSnapshot ? buildBrowserTabSnapshotUrl(tab) : null;
  const snapshotSrc = baseSrc && retrySeqZero > 0 ? `${baseSrc}&r=${retrySeqZero}` : baseSrc;
  const showImage = Boolean(snapshotSrc) && loadedKey === snapshotKey;

  return (
    <div className="hi0-browser-niri-preview">
      {snapshotSrc ? (
        <img
          src={snapshotSrc}
          alt={tabLabel}
          className="hi0-browser-niri-snapshot"
          data-loaded={String(showImage)}
          draggable={false}
          onLoad={() => setLoadedKey(snapshotKey)}
          onError={() => setFailedKey(snapshotKey)}
        />
      ) : null}
      {!showImage ? (
        <div className="hi0-browser-niri-placeholder">
          <span className="hi0-browser-niri-placeholder__icon">
            <TabFavicon url={tab.url} loading={Boolean(tab.loading)} size={18} />
          </span>
          <span className="hi0-browser-niri-placeholder__host">{hostLabel}</span>
          <span className="hi0-browser-niri-placeholder__title">
            {tab.loading ? t('browser.layout.loadingPreview') : tabLabel}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function Hi0BrowserWindow({
  tabs,
  activeTabId,
  rect,
  maximized,
  focused,
  agentControlActive = false,
  zIndex,
  lastDownload = null,
  contextMenu = null,
  onDismissContextMenu,
  viewportRef,
  viewportSlot,
  viewportOverlay,
  navigationError = null,
  onDismissNavigationError,
  unavailableReason = null,
  onRetryAvailability,
  onOpenExternalUrl,
  onFocus,
  onRectChange,
  onToggleMaximize,
  onMinimize,
  onCloseAll,
  onSelectTab,
  onNewTab,
  onCloseTab,
  onReopenClosedTab,
  onNavigate,
  onHistory,
  preferredLayoutMode,
  onPreferredLayoutModeChange,
  canvasSafeInsets = null,
  highlightedSourceUrl = null,
  spatialDeliverable = null,
  onDismissSpatialDeliverable,
  onOpenDeliverableSourceUrl,
}: Hi0BrowserWindowProps) {
  const { t } = useI18n();
  const winRef = useRef<HTMLDivElement>(null);
  const newTabInputId = useId();

  const [editingUrl, setEditingUrl] = useState(false);
  const [draftUrl, setDraftUrl] = useState('');
  const [newTabQuery, setNewTabQuery] = useState('');
  const [rechecking, setRechecking] = useState(false);
  const [internalPreferredLayout, setInternalPreferredLayout] =
    useState<BrowserStageLayoutMode | null>(null);
  const [manualCamera, setManualCamera] = useState<SpatialCanvasCamera | null>(null);
  const [isCanvasPanning, setIsCanvasPanning] = useState(false);
  const [focusedDeliverable, setFocusedDeliverable] = useState(false);
  const [localHoveredSourceUrl, setLocalHoveredSourceUrl] = useState<string | null>(null);
  const [hoveredRecededTabId, setHoveredRecededTabId] = useState<string | null>(null);
  const [measuredStageSize, setMeasuredStageSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const liveCanvasActivity = useLiveCanvasActivity();

  const hasDeliverableCard = Boolean(spatialDeliverable);
  const totalCanvasCards = tabs.length + (hasDeliverableCard ? 1 : 0);
  const resolvedPreferredLayout =
    preferredLayoutMode !== undefined ? preferredLayoutMode : internalPreferredLayout;
  const effectiveLayout = resolveEffectiveBrowserLayoutMode(
    tabs.length,
    resolvedPreferredLayout,
    hasDeliverableCard,
  );
  const setPreferredLayout = useCallback(
    (next: BrowserStageLayoutMode) => {
      if (preferredLayoutMode === undefined) {
        setInternalPreferredLayout(next);
      }
      onPreferredLayoutModeChange?.(next);
    },
    [preferredLayoutMode, onPreferredLayoutModeChange],
  );

  // Track only downloads that complete after this window mounted
  const initialDownloadIdRef = useRef<string | null>(lastDownload?.id ?? null);
  const [visibleDownload, setVisibleDownload] = useState<HostBrowserDownloadNotice | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const newTabInputRef = useRef<HTMLInputElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const tabstripRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const stageTrackRef = useRef<HTMLDivElement>(null);
  const prevTabCountRef = useRef<number>(tabs.length);
  const lastRevealedDeliverableIdRef = useRef<string | null>(
    spatialDeliverable?.outputId ?? null,
  );

  const activeTab = tabs.find((item) => item.id === activeTabId) ?? tabs[0] ?? null;
  const display = splitDisplayUrl(activeTab?.url ?? '');
  const showInstallGuide = Boolean(unavailableReason) && tabs.length === 0 && !hasDeliverableCard;
  const isFullscreenOverview = effectiveLayout === 'overview' && !showInstallGuide;
  const isNewTab = !showInstallGuide && Boolean(activeTab) && isNewTabBrowserUrl(activeTab?.url);
  const showNewTabOverlay = isNewTab && !agentControlActive;
  const isLoading = Boolean(activeTab?.loading);

  const fallbackStageSize = useMemo(() => {
    if (isFullscreenOverview) {
      const vw =
        typeof window !== 'undefined' && window.innerWidth > 0
          ? window.innerWidth
          : Math.max(320, rect.width);
      const vh =
        typeof window !== 'undefined' && window.innerHeight > 0
          ? window.innerHeight
          : Math.max(220, rect.height);
      return {
        width: Math.max(320, vw),
        height: Math.max(220, vh),
      };
    }
    const chromeH = 76;
    if (maximized) {
      const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440;
      const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 900;
      return {
        width: Math.max(320, vw - 24),
        height: Math.max(220, vh - 156 - chromeH),
      };
    }
    return {
      width: Math.max(320, rect.width),
      height: Math.max(220, rect.height - chromeH),
    };
  }, [isFullscreenOverview, maximized, rect.height, rect.width]);

  const effectiveStageSize = measuredStageSize ?? fallbackStageSize;
  const isSpotlightLayout =
    effectiveLayout === 'overview' &&
    Boolean(spatialDeliverable && (spatialDeliverable.document !== null || tabs.length === 0));
  const canvasCardIds = useMemo(
    () =>
      hasDeliverableCard
        ? [...tabs.map((item) => item.id), SPATIAL_DELIVERABLE_CARD_ID]
        : tabs.map((item) => item.id),
    [hasDeliverableCard, tabs],
  );
  const spatialLayout = useMemo(
    () =>
      isSpotlightLayout
        ? computeSpotlightCanvasLayout(
            tabs.map((item) => item.id),
            SPATIAL_DELIVERABLE_CARD_ID,
            effectiveStageSize,
            canvasSafeInsets,
          )
        : computeSpatialCanvasLayout(canvasCardIds, effectiveStageSize, canvasSafeInsets),
    [canvasCardIds, canvasSafeInsets, effectiveStageSize, isSpotlightLayout, tabs],
  );
  const deliverableSpatialCard = useMemo(
    () =>
      hasDeliverableCard
        ? (spatialLayout.cards.find((card) => card.tabId === SPATIAL_DELIVERABLE_CARD_ID) ?? null)
        : null,
    [hasDeliverableCard, spatialLayout.cards],
  );
  const activeSpatialCard = useMemo(
    () =>
      (activeTab
        ? spatialLayout.cards.find((card) => card.tabId === activeTab.id)
        : undefined) ?? null,
    [activeTab, spatialLayout.cards],
  );
  const effectiveHighlightedSourceUrl = localHoveredSourceUrl ?? highlightedSourceUrl;
  const highlightedTabId = useMemo(
    () => matchBrowserTabBySourceUrl(tabs, effectiveHighlightedSourceUrl),
    [effectiveHighlightedSourceUrl, tabs],
  );
  const aiActiveTabIds = useMemo(() => {
    const activeSet = new Set<string>();
    for (const tab of tabs) {
      if (tab.loading) {
        activeSet.add(tab.id);
      }
      if (agentControlActive && tab.id === activeTab?.id) {
        activeSet.add(tab.id);
      }
    }
    if (liveCanvasActivity.phase === 'browsing') {
      for (const tid of liveCanvasActivity.activeTabIds) {
        const matched = tabs.find((item) => item.id === tid || item.targetId === tid);
        if (matched) activeSet.add(matched.id);
      }
      for (const u of liveCanvasActivity.activeUrls) {
        const matchedId = matchBrowserTabBySourceUrl(tabs, u);
        if (matchedId) activeSet.add(matchedId);
      }
    }
    return activeSet;
  }, [activeTab?.id, agentControlActive, liveCanvasActivity, tabs]);
  const liveTabUrls = useMemo(() => tabs.map((item) => item.url), [tabs]);

  const activeCamera = manualCamera ?? spatialLayout.fitCamera;
  const atFitAll = manualCamera === null || isCameraAtFitAll(activeCamera, spatialLayout.fitCamera);
  const activeCameraRef = useRef<SpatialCanvasCamera>(activeCamera);
  activeCameraRef.current = activeCamera;
  const spatialLayoutRef = useRef<SpatialCanvasLayout>(spatialLayout);
  spatialLayoutRef.current = spatialLayout;
  const effectiveStageSizeRef = useRef(effectiveStageSize);
  effectiveStageSizeRef.current = effectiveStageSize;

  const commitManualCamera = useCallback((next: SpatialCanvasCamera | null) => {
    activeCameraRef.current = next ?? spatialLayoutRef.current.fitCamera;
    setManualCamera(next);
  }, []);

  useEffect(() => {
    if (editingUrl) {
      setDraftUrl(display.editable);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editingUrl]);

  // Reset per-tab ephemeral UI when switching active tab
  useEffect(() => {
    setEditingUrl(false);
    setNewTabQuery('');
    onDismissNavigationError?.();
    onDismissContextMenu?.();
  }, [activeTab?.id]);

  // Auto-focus the New Tab large search input when opening a fresh tab
  useEffect(() => {
    if (!showNewTabOverlay || !focused || editingUrl) return;
    const raf = requestAnimationFrame(() => {
      if (document.activeElement !== inputRef.current) {
        newTabInputRef.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [showNewTabOverlay, focused, editingUrl, activeTab?.id]);

  // Show ephemeral download pill for newly completed downloads
  useEffect(() => {
    if (!lastDownload || lastDownload.id === initialDownloadIdRef.current) return;
    initialDownloadIdRef.current = lastDownload.id;
    setVisibleDownload(lastDownload);
    const timer = window.setTimeout(() => {
      setVisibleDownload((prev) => (prev?.id === lastDownload.id ? null : prev));
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [lastDownload?.id]);

  // Keep active tab scrolled cleanly into view inside horizontal strip
  useEffect(() => {
    const strip = tabstripRef.current;
    if (!strip || !activeTab) return;
    const activeEl = strip.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeTab?.id, tabs.length]);

  // Measure stage track size so Spatial Overview Canvas `Fit All` camera adapts seamlessly to window resizes
  useLayoutEffect(() => {
    const track = stageTrackRef.current;
    if (!track) return;
    const syncSize = () => {
      const w = Math.round(track.clientWidth);
      const h = Math.round(track.clientHeight);
      if (w >= 120 && h >= 100) {
        setMeasuredStageSize((prev) => (prev && prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };
    syncSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(track);
    return () => ro.disconnect();
  }, [focusedDeliverable, isFullscreenOverview, maximized, rect.height, rect.width, showInstallGuide]);

  // Never leave `editingUrl` stuck true when entering full-screen `overview` where the omnibar is unmounted
  useEffect(() => {
    if (isFullscreenOverview && editingUrl) {
      setEditingUrl(false);
    }
  }, [editingUrl, isFullscreenOverview]);

  // Automatically re-frame `Fit All` when tabs open/close, and reveal Spatial Overview Canvas
  // when multi-source tabs arrive simultaneously or during active Agent execution
  useEffect(() => {
    const prevCount = prevTabCountRef.current;
    prevTabCountRef.current = tabs.length;
    if (tabs.length !== prevCount) {
      setManualCamera(null);
      const addedCount = tabs.length - prevCount;
      if (
        addedCount > 0 &&
        totalCanvasCards >= 2 &&
        resolvedPreferredLayout === 'single' &&
        (addedCount >= 2 || agentControlActive)
      ) {
        setFocusedDeliverable(false);
        setPreferredLayout('overview');
      }
    }
  }, [agentControlActive, resolvedPreferredLayout, setPreferredLayout, tabs.length, totalCanvasCards]);

  // Automatically re-frame when Deliverable enters Output Spotlight (document arrives)
  const prevSpotlightRef = useRef(isSpotlightLayout);
  useEffect(() => {
    if (isSpotlightLayout && !prevSpotlightRef.current) {
      setManualCamera(null);
    }
    prevSpotlightRef.current = isSpotlightLayout;
  }, [isSpotlightLayout]);

  // Automatically reveal Spatial Overview Canvas when a newly synthesized Intelligent UI Deliverable Card arrives
  useEffect(() => {
    if (!spatialDeliverable) {
      lastRevealedDeliverableIdRef.current = null;
      setFocusedDeliverable(false);
      setLocalHoveredSourceUrl(null);
      return;
    }
    if (lastRevealedDeliverableIdRef.current !== spatialDeliverable.outputId) {
      lastRevealedDeliverableIdRef.current = spatialDeliverable.outputId;
      setFocusedDeliverable(false);
      setManualCamera(null);
      if (resolvedPreferredLayout === 'single') {
        setPreferredLayout('overview');
      }
    }
  }, [resolvedPreferredLayout, setPreferredLayout, spatialDeliverable]);

  // Non-passive wheel + macOS WKWebView GestureEvent (`gesturestart`/`gesturechange`/`gestureend`)
  // handler on Spatial Overview Canvas for smooth cursor-focal trackpad pinch zoom & 2D pan
  useEffect(() => {
    if (effectiveLayout !== 'overview' || showInstallGuide) return;
    const track = stageTrackRef.current;
    if (!track) return;
    let wheelSettleTimer: number | null = null;
    let gestureBaseScale: number | null = null;

    const markActiveGesture = () => {
      setIsCanvasPanning(true);
      if (wheelSettleTimer !== null) {
        window.clearTimeout(wheelSettleTimer);
      }
      wheelSettleTimer = window.setTimeout(() => {
        wheelSettleTimer = null;
        setIsCanvasPanning(false);
      }, 140);
    };

    const resolveGestureFocal = (ev: { clientX?: number; clientY?: number }) => {
      const bounds = track.getBoundingClientRect();
      const hasClientPoint =
        typeof ev.clientX === 'number' &&
        typeof ev.clientY === 'number' &&
        Number.isFinite(ev.clientX) &&
        Number.isFinite(ev.clientY) &&
        (ev.clientX !== 0 || ev.clientY !== 0);
      return hasClientPoint
        ? {
            x: ev.clientX! - bounds.left,
            y: ev.clientY! - bounds.top,
          }
        : {
            x: bounds.width / 2,
            y: bounds.height / 2,
          };
    };

    const onWheel = (ev: WheelEvent) => {
      if (!ev.ctrlKey && !ev.metaKey && ev.target instanceof Element) {
        const deliverableScroll = ev.target.closest<HTMLElement>(
          '.hi0-spatial-deliverable__scroll',
        );
        if (
          deliverableScroll &&
          deliverableScroll.scrollHeight > deliverableScroll.clientHeight + 2
        ) {
          const dy = ev.deltaY;
          const canScrollUp = dy < 0 && deliverableScroll.scrollTop > 0;
          const canScrollDown =
            dy > 0 &&
            deliverableScroll.scrollTop + deliverableScroll.clientHeight <
              deliverableScroll.scrollHeight - 1;
          if (canScrollUp || canScrollDown) {
            ev.stopPropagation();
            return;
          }
        }
      }
      ev.preventDefault();
      ev.stopPropagation();
      markActiveGesture();
      const layout = spatialLayoutRef.current;
      const curCam = activeCameraRef.current;
      const stageSize = effectiveStageSizeRef.current;
      if (ev.ctrlKey || ev.metaKey) {
        const focal = resolveGestureFocal(ev);
        const zoomFactor = Math.exp(-ev.deltaY * 0.0045);
        commitManualCamera(zoomSpatialCameraAtPoint(curCam, focal, curCam.scale * zoomFactor));
        return;
      }
      commitManualCamera(
        panSpatialCamera(curCam, -ev.deltaX, -ev.deltaY, {
          worldWidth: layout.worldWidth,
          worldHeight: layout.worldHeight,
          viewportWidth: stageSize.width,
          viewportHeight: stageSize.height,
        }),
      );
    };

    type WebKitGestureEventLike = Event & {
      scale?: number;
      clientX?: number;
      clientY?: number;
    };

    const onGestureStart = (rawEv: Event) => {
      rawEv.preventDefault();
      rawEv.stopPropagation();
      gestureBaseScale = activeCameraRef.current.scale;
      setIsCanvasPanning(true);
    };

    const onGestureChange = (rawEv: Event) => {
      const ev = rawEv as WebKitGestureEventLike;
      ev.preventDefault();
      ev.stopPropagation();
      const scaleFactor = typeof ev.scale === 'number' && Number.isFinite(ev.scale) && ev.scale > 0 ? ev.scale : 1;
      const baseScale = gestureBaseScale ?? activeCameraRef.current.scale;
      const focal = resolveGestureFocal(ev);
      commitManualCamera(
        zoomSpatialCameraAtPoint(activeCameraRef.current, focal, baseScale * scaleFactor),
      );
    };

    const onGestureEnd = (rawEv: Event) => {
      rawEv.preventDefault();
      rawEv.stopPropagation();
      gestureBaseScale = null;
      setIsCanvasPanning(false);
    };

    track.addEventListener('wheel', onWheel, { passive: false });
    track.addEventListener('gesturestart', onGestureStart, { passive: false });
    track.addEventListener('gesturechange', onGestureChange, { passive: false });
    track.addEventListener('gestureend', onGestureEnd, { passive: false });
    return () => {
      if (wheelSettleTimer !== null) {
        window.clearTimeout(wheelSettleTimer);
      }
      track.removeEventListener('wheel', onWheel);
      track.removeEventListener('gesturestart', onGestureStart);
      track.removeEventListener('gesturechange', onGestureChange);
      track.removeEventListener('gestureend', onGestureEnd);
    };
  }, [commitManualCamera, effectiveLayout, focusedDeliverable, showInstallGuide]);

  // Close web context menu on outside pointerdown, blur, or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (contextMenuRef.current?.contains(target)) return;
      onDismissContextMenu?.();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onDismissContextMenu?.();
      }
    };
    const onBlur = () => onDismissContextMenu?.();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [contextMenu, onDismissContextMenu]);

  const activePointerCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activePointerCleanupRef.current?.();
      activePointerCleanupRef.current = null;
    };
  }, []);

  // Desktop browser keyboard shortcuts — strictly gated on focused && !agentControlActive
  useEffect(() => {
    if (!focused || agentControlActive || showInstallGuide) return;
    const onKey = (ev: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"], .hi0-launcher')) return;

      // Escape stops active page loading when no local overlay/editor is open,
      // or returns from 1:1 Focus view back to the multi-window Spatial Overview Canvas (`Fit All`).
      if (
        ev.key === 'Escape' &&
        !editingUrl &&
        !contextMenu &&
        !(
          document.activeElement instanceof HTMLElement &&
          document.activeElement.closest('.hi0-spirit-dock')
        )
      ) {
        if (
          document.activeElement instanceof HTMLElement &&
          document.activeElement.closest('.hi0-spatial-deliverable') &&
          document.activeElement.matches(
            'input, textarea, select, [role="combobox"], [role="listbox"]',
          )
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          document.activeElement.blur();
          return;
        }
        if (focusedDeliverable) {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          setFocusedDeliverable(false);
          return;
        }
        if (activeTab?.loading && effectiveLayout === 'single') {
          ev.preventDefault();
          ev.stopPropagation();
          onHistory(activeTab.id, 'stop');
          return;
        }
        if (totalCanvasCards >= 2 && effectiveLayout === 'single') {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          setManualCamera(null);
          setPreferredLayout('overview');
          return;
        }
        if (effectiveLayout === 'overview' && !atFitAll) {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          setManualCamera(null);
          return;
        }
      }

      // Ctrl+Tab / Ctrl+Shift+Tab cycles tabs
      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key === 'Tab' && tabs.length > 1) {
        ev.preventDefault();
        ev.stopPropagation();
        const curIdx = tabs.findIndex((item) => item.id === activeTab?.id);
        const delta = ev.shiftKey ? -1 : 1;
        const nextIdx = ((curIdx >= 0 ? curIdx : 0) + delta + tabs.length) % tabs.length;
        onSelectTab(tabs[nextIdx].id);
        return;
      }

      if (!(ev.metaKey || ev.ctrlKey)) return;
      const k = ev.key.toLowerCase();
      if (k === 'l') {
        if (!activeTab) return;
        ev.preventDefault();
        ev.stopPropagation();
        onDismissNavigationError?.();
        if (isFullscreenOverview) {
          setPreferredLayout('single');
        }
        setEditingUrl(true);
      } else if (k === 't' && ev.shiftKey && onReopenClosedTab) {
        ev.preventDefault();
        ev.stopPropagation();
        onFocus();
        onReopenClosedTab();
      } else if (k === 't') {
        ev.preventDefault();
        ev.stopPropagation();
        onFocus();
        if (isFullscreenOverview) {
          setPreferredLayout('single');
        }
        onNewTab();
      } else if (k === 'w' && activeTab) {
        ev.preventDefault();
        ev.stopPropagation();
        onCloseTab(activeTab.id);
      } else if (k === 'r' && activeTab) {
        ev.preventDefault();
        ev.stopPropagation();
        onHistory(activeTab.id, 'reload');
      } else if (/^[1-9]$/.test(k) && tabs.length > 1) {
        ev.preventDefault();
        ev.stopPropagation();
        const n = Number(k);
        const target = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1];
        if (target) onSelectTab(target.id);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [
    focused,
    agentControlActive,
    showInstallGuide,
    editingUrl,
    contextMenu,
    activeTab,
    tabs,
    onNewTab,
    onCloseTab,
    onReopenClosedTab,
    onSelectTab,
    onHistory,
    onDismissNavigationError,
    effectiveLayout,
    isFullscreenOverview,
    atFitAll,
    focusedDeliverable,
    totalCanvasCards,
    setPreferredLayout,
    onFocus,
  ]);

  const handleCanvasPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (effectiveLayout !== 'overview') return;
    const target = ev.target as HTMLElement | null;
    const isMiddleDrag = ev.button === 1;
    const isBackgroundDrag =
      ev.button === 0 &&
      !target?.closest('.hi0-browser-spatial-card');
    if (!isMiddleDrag && !isBackgroundDrag) return;

    ev.preventDefault();
    ev.stopPropagation();
    onFocus();
    activePointerCleanupRef.current?.();

    const startX = ev.clientX;
    const startY = ev.clientY;
    const originCam = activeCameraRef.current;
    let moved = false;

    const onMove = (mv: PointerEvent) => {
      const dx = mv.clientX - startX;
      const dy = mv.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      if (!moved) {
        moved = true;
        setIsCanvasPanning(true);
      }
      const layout = spatialLayoutRef.current;
      const stageSize = effectiveStageSizeRef.current;
      setManualCamera(
        panSpatialCamera(originCam, dx, dy, {
          worldWidth: layout.worldWidth,
          worldHeight: layout.worldHeight,
          viewportWidth: stageSize.width,
          viewportHeight: stageSize.height,
        }),
      );
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cleanup);
      setIsCanvasPanning(false);
      if (activePointerCleanupRef.current === cleanup) {
        activePointerCleanupRef.current = null;
      }
    };

    const onUp = () => {
      const didMove = moved;
      cleanup();
      if (!didMove && isBackgroundDrag) {
        setManualCamera(null);
      }
    };

    activePointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cleanup);
  };

  const startDrag = (ev: React.PointerEvent) => {
    if (ev.button !== 0) return;
    if ((ev.target as HTMLElement).closest('button, input, form, [role="tab"]')) return;
    ev.preventDefault();
    ev.stopPropagation();
    onFocus();
    if (maximized) return;
    activePointerCleanupRef.current?.();

    const startX = ev.clientX;
    const startY = ev.clientY;
    const origX = rect.x;
    const origY = rect.y;

    const onMove = (mv: PointerEvent) => {
      const nextX = Math.max(80 - rect.width, Math.min(window.innerWidth - 120, origX + (mv.clientX - startX)));
      const nextY = Math.max(60, Math.min(window.innerHeight - 120, origY + (mv.clientY - startY)));
      onRectChange({ ...rect, x: nextX, y: nextY });
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (activePointerCleanupRef.current === cleanup) {
        activePointerCleanupRef.current = null;
      }
    };
    activePointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const startResize = (edges: 'e' | 'w' | 's' | 'se' | 'sw') => (ev: React.PointerEvent) => {
    if (ev.button !== 0 || maximized) return;
    ev.preventDefault();
    ev.stopPropagation();
    onFocus();
    activePointerCleanupRef.current?.();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const orig = { ...rect };

    const onMove = (mv: PointerEvent) => {
      const dx = mv.clientX - startX;
      const dy = mv.clientY - startY;
      let { x, y, width, height } = orig;
      if (edges.includes('e')) {
        width = Math.max(320, Math.min(window.innerWidth - x - 8, orig.width + dx));
      }
      if (edges.includes('w')) {
        const nextW = Math.max(320, orig.width - dx);
        x = orig.x + (orig.width - nextW);
        width = nextW;
      }
      if (edges.includes('s')) {
        height = Math.max(300, Math.min(window.innerHeight - y - 96, orig.height + dy));
      }
      onRectChange({ x, y, width, height });
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (activePointerCleanupRef.current === cleanup) {
        activePointerCleanupRef.current = null;
      }
    };
    activePointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const handleSubmitUrl = (ev: React.FormEvent) => {
    ev.preventDefault();
    const trimmed = draftUrl.trim();
    setEditingUrl(false);
    if (!trimmed || !activeTab) return;
    onDismissNavigationError?.();
    onNavigate(activeTab.id, trimmed);
  };

  const handleSubmitNewTabSearch = (ev: React.FormEvent) => {
    ev.preventDefault();
    const trimmed = newTabQuery.trim();
    if (!trimmed || !activeTab) return;
    onDismissNavigationError?.();
    onNavigate(activeTab.id, trimmed);
  };

  const handleTabKeyDown = (ev: React.KeyboardEvent<HTMLButtonElement>, idx: number, tabId: string) => {
    if (tabs.length === 0) return;
    let targetIdx: number | null = null;
    if (ev.key === 'ArrowRight') {
      targetIdx = (idx + 1) % tabs.length;
    } else if (ev.key === 'ArrowLeft') {
      targetIdx = (idx - 1 + tabs.length) % tabs.length;
    } else if (ev.key === 'Home') {
      targetIdx = 0;
    } else if (ev.key === 'End') {
      targetIdx = tabs.length - 1;
    } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
      ev.preventDefault();
      onCloseTab(tabId);
      return;
    }
    if (targetIdx !== null) {
      ev.preventDefault();
      ev.stopPropagation();
      const targetTab = tabs[targetIdx];
      if (targetTab) {
        onSelectTab(targetTab.id);
        requestAnimationFrame(() => {
          tabButtonRefs.current.get(targetTab.id)?.focus();
        });
      }
    }
  };

  const boxStyle: React.CSSProperties = isFullscreenOverview
    ? {
        left: 0,
        top: 0,
        width: '100vw',
        height: '100vh',
        zIndex,
      }
    : maximized
      ? {
          left: 12,
          top: 60,
          width: 'calc(100vw - 24px)',
          height: 'calc(100vh - 156px)',
          zIndex,
        }
      : {
          left: rect.x,
          top: rect.y,
          width: rect.width,
          height: rect.height,
          zIndex,
        };

  const openExternal = (url: string) => {
    if (onOpenExternalUrl) {
      onOpenExternalUrl(url);
    } else if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  // Clamp context menu cleanly inside the browser window box
  const contextMenuStyle: React.CSSProperties | undefined = (() => {
    if (!contextMenu) return undefined;
    const bounds = winRef.current?.getBoundingClientRect();
    const relX = bounds ? contextMenu.clientX - bounds.left : contextMenu.clientX;
    const relY = bounds ? contextMenu.clientY - bounds.top : contextMenu.clientY;
    const maxW = bounds ? bounds.width : rect.width;
    const maxH = bounds ? bounds.height : rect.height;
    const menuW = 204;
    const menuH = 190;
    const left = Math.max(8, Math.min(relX, Math.max(8, maxW - menuW - 8)));
    const top = Math.max(44, Math.min(relY, Math.max(44, maxH - menuH - 8)));
    return { left, top };
  })();

  return (
    <div
      ref={winRef}
      className="hi0-browser-win"
      data-focused={String(focused)}
      data-maximized={String(maximized)}
      data-canvas-fullscreen={isFullscreenOverview ? 'true' : undefined}
      style={boxStyle}
      onPointerDownCapture={(ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.closest('button, input, form, [role="tab"], [role="menu"]')) {
          return;
        }
        onFocus();
      }}
    >
      {/* Row 1: Unified seamless horizontal tab strip + window controls (hidden in 100vw×100vh edge-to-edge Spatial Canvas) */}
      {!isFullscreenOverview ? (
      <div
        className="hi0-browser-tabbar"
        onPointerDown={startDrag}
        onDoubleClick={(ev) => {
          if ((ev.target as HTMLElement).closest('button, input, form, [role="tab"]')) return;
          onToggleMaximize();
        }}
      >
        <span className="hi0-browser-brand" aria-hidden="true">
          <AppIcon
            app={{ id: 'chromium', title: 'Chromium', kind: 'builtin', installed: true }}
            size={16}
          />
        </span>

        <div
          ref={tabstripRef}
          className="hi0-browser-tabstrip"
          role="tablist"
          aria-label={t('browser.sidebarAria')}
          onWheel={(ev) => {
            if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
              ev.currentTarget.scrollLeft += ev.deltaY;
            }
          }}
        >
          {tabs.map((tab, idx) => {
            const isActive = tab.id === activeTab?.id;
            const tabDisplay = splitDisplayUrl(tab.url);
            const tabLabel =
              tabDisplay.kind === 'new-tab'
                ? t('browser.newTab')
                : tab.title || tabDisplay.host || t('browser.newTab');
            return (
              <div
                key={tab.id}
                className="hi0-browser-tab"
                data-active={String(isActive)}
              >
                <button
                  ref={(node) => {
                    if (node) tabButtonRefs.current.set(tab.id, node);
                    else tabButtonRefs.current.delete(tab.id);
                  }}
                  type="button"
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-selected={isActive}
                  className="hi0-browser-tab-trigger"
                  title={tabDisplay.editable ? `${tabLabel} — ${tabDisplay.editable}` : tabLabel}
                  onPointerDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.button === 1) {
                      ev.preventDefault();
                      onCloseTab(tab.id);
                    }
                  }}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (!isActive) {
                      onSelectTab(tab.id);
                    } else {
                      onFocus();
                    }
                  }}
                  onKeyDown={(ev) => handleTabKeyDown(ev, idx, tab.id)}
                >
                  <TabFavicon url={tab.url} loading={Boolean(tab.loading)} size={13} />
                  <span className="hi0-browser-tab-title">{tabLabel}</span>
                </button>
                <button
                  type="button"
                  className="hi0-browser-tab-close"
                  aria-label={t('browser.closeTabAria', { title: tabLabel })}
                  title={t('common.close')}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                >
                  <X size={11.5} strokeWidth={2} />
                </button>
              </div>
            );
          })}

          {!showInstallGuide ? (
            <button
              type="button"
              className="hi0-browser-newtab-btn"
              title={t('browser.newTab')}
              aria-label={t('browser.newTab')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                onNewTab();
              }}
            >
              <Plus size={13.5} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : (
            <span className="hi0-browser-guide-bar-title">Chromium</span>
          )}
        </div>

        {/* Standard Hi0 window controls */}
        <div className="hi0-win-controls">
          <button
            type="button"
            className="hi0-win-ghost hi0-win-ghost--minimize"
            aria-label={t('stage.window.minimize')}
            title={t('stage.window.minimize')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              onMinimize();
            }}
          >
            <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
              <path d="M2.25 7h9.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="hi0-win-ghost hi0-win-ghost--maximize"
            aria-label={maximized ? t('stage.window.restore') : t('stage.window.maximize')}
            title={maximized ? t('stage.window.restore') : t('stage.window.maximize')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              onToggleMaximize();
            }}
          >
            {maximized ? (
              <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
                <path
                  d="M4.6 4.25V3.1c0-.72.58-1.3 1.3-1.3h4.55c.72 0 1.3.58 1.3 1.3v4.55c0 .72-.58 1.3-1.3 1.3H9.25"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <rect x="2" y="4.25" width="7.25" height="7.25" rx="1.45" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            ) : (
              <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
                <rect x="2.25" y="2.25" width="9.5" height="9.5" rx="1.75" stroke="currentColor" strokeWidth="1.35" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="hi0-win-ghost hi0-win-ghost--close"
            aria-label={t('common.close')}
            title={t('common.close')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              onCloseAll();
            }}
          >
            <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
              <path d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>
      ) : null}

      {/* Row 2: Unified navigation + centered pill omnibar (hidden in 100vw×100vh edge-to-edge Spatial Canvas) */}
      {!showInstallGuide && !isFullscreenOverview ? (
        <div className="hi0-browser-navbar">
          <div className="hi0-browser-nav-group">
            <button
              type="button"
              className="hi0-browser-nav-btn"
              disabled={!activeTab?.canGoBack}
              title={t('browser.back')}
              aria-label={t('browser.back')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                if (activeTab) onHistory(activeTab.id, 'back');
              }}
            >
              <ChevronLeft size={15} strokeWidth={1.85} />
            </button>

            <button
              type="button"
              className="hi0-browser-nav-btn"
              disabled={!activeTab?.canGoForward}
              title={t('browser.forward')}
              aria-label={t('browser.forward')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                if (activeTab) onHistory(activeTab.id, 'forward');
              }}
            >
              <ChevronRight size={15} strokeWidth={1.85} />
            </button>

            <button
              type="button"
              className="hi0-browser-nav-btn"
              disabled={!activeTab}
              title={isLoading ? t('browser.stopLoading') : t('common.refresh')}
              aria-label={isLoading ? t('browser.stopLoading') : t('common.refresh')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                if (activeTab) onHistory(activeTab.id, isLoading ? 'stop' : 'reload');
              }}
            >
              {isLoading ? (
                <X size={13.5} strokeWidth={2} />
              ) : (
                <RotateCw size={13} strokeWidth={1.9} />
              )}
            </button>
          </div>

          <div className="hi0-browser-url-wrap">
            {editingUrl ? (
              <form
                className="hi0-browser-url-form"
                onSubmit={handleSubmitUrl}
                onPointerDown={(ev) => ev.stopPropagation()}
              >
                <input
                  ref={inputRef}
                  type="text"
                  className="hi0-browser-url-input"
                  value={draftUrl}
                  placeholder={t('browser.urlPlaceholder')}
                  aria-label={t('browser.enterUrl')}
                  onChange={(ev) => {
                    setDraftUrl(ev.target.value);
                    if (navigationError) onDismissNavigationError?.();
                  }}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === 'Enter' && isImeConfirmKey(ev)) {
                      ev.preventDefault();
                      return;
                    }
                    if (ev.key === 'Escape') {
                      ev.preventDefault();
                      setEditingUrl(false);
                    }
                  }}
                  onKeyUp={(ev) => ev.stopPropagation()}
                  onBlur={() => setEditingUrl(false)}
                />
              </form>
            ) : (
              <button
                type="button"
                className="hi0-browser-omnibar"
                data-placeholder={String(display.kind === 'new-tab')}
                title={display.editable || t('browser.enterUrl')}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onDismissNavigationError?.();
                  setEditingUrl(true);
                }}
              >
                <span className="hi0-browser-omnibar__lead" aria-hidden="true">
                  <OmnibarLeadIcon kind={display.kind} />
                </span>
                <span className="hi0-browser-url-host">
                  {display.kind === 'new-tab' ? t('browser.urlPlaceholder') : display.host}
                </span>
                {display.path ? <span className="hi0-browser-url-path">{display.path}</span> : null}
              </button>
            )}
          </div>

          <div className="hi0-browser-layout-slot">
            {totalCanvasCards >= 2 ? (
              <div
                className="hi0-browser-layout-bar"
                role="group"
                aria-label={t('browser.layout.aria')}
                onPointerDown={(ev) => ev.stopPropagation()}
              >
                <span className="hi0-browser-layout-count" aria-hidden="true">
                  {totalCanvasCards}
                </span>
                <button
                  type="button"
                  className="hi0-browser-layout-btn"
                  data-active={String(effectiveLayout === 'overview')}
                  data-layout-mode="overview"
                  aria-pressed={effectiveLayout === 'overview'}
                  title={t('browser.layout.overviewHint')}
                  aria-label={t('browser.layout.overview')}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setManualCamera(null);
                    setPreferredLayout('overview');
                  }}
                >
                  <LayoutGrid size={12.5} strokeWidth={1.9} aria-hidden="true" />
                  <span className="hi0-browser-layout-btn__label">
                    {t('browser.layout.overview')}
                  </span>
                </button>
                <button
                  type="button"
                  className="hi0-browser-layout-btn"
                  data-active={String(effectiveLayout === 'single')}
                  data-layout-mode="single"
                  aria-pressed={effectiveLayout === 'single'}
                  title={t('browser.layout.singleHint')}
                  aria-label={t('browser.layout.single')}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setPreferredLayout('single');
                  }}
                >
                  <Square size={12} strokeWidth={1.9} aria-hidden="true" />
                  <span className="hi0-browser-layout-btn__label">
                    {t('browser.layout.single')}
                  </span>
                </button>
              </div>
            ) : null}
          </div>

          <div
            className="hi0-browser-progress"
            data-loading={String(isLoading)}
            aria-hidden="true"
          >
            <div className="hi0-browser-progress__bar" />
          </div>
        </div>
      ) : null}

      {/* Native-feeling Web Right-Click Context Menu */}
      {contextMenu && !showInstallGuide ? (
        <div
          ref={contextMenuRef}
          className="hi0-browser-menu hi0-browser-menu--context"
          role="menu"
          aria-label={t('browser.context.aria')}
          style={contextMenuStyle}
          onPointerDown={(ev) => ev.stopPropagation()}
        >
          {contextMenu.linkUrl ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="hi0-browser-menu__item"
                onClick={() => {
                  const link = contextMenu.linkUrl!;
                  onDismissContextMenu?.();
                  onNewTab(link);
                }}
              >
                <ExternalLink size={13.5} strokeWidth={1.85} aria-hidden="true" />
                <span className="hi0-browser-menu__item-label">
                  {t('browser.context.openLinkNewTab')}
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="hi0-browser-menu__item"
                onClick={() => {
                  const link = contextMenu.linkUrl!;
                  onDismissContextMenu?.();
                  void copyTextToClipboard(link);
                }}
              >
                <Link2 size={13.5} strokeWidth={1.85} aria-hidden="true" />
                <span className="hi0-browser-menu__item-label">
                  {t('browser.context.copyLink')}
                </span>
              </button>
            </>
          ) : null}

          {contextMenu.selectionText ? (
            <button
              type="button"
              role="menuitem"
              className="hi0-browser-menu__item"
              onClick={() => {
                const text = contextMenu.selectionText!;
                onDismissContextMenu?.();
                void copyTextToClipboard(text);
              }}
            >
              <Copy size={13.5} strokeWidth={1.85} aria-hidden="true" />
              <span className="hi0-browser-menu__item-label">
                {t('browser.context.copyText')}
              </span>
            </button>
          ) : null}

          {contextMenu.linkUrl || contextMenu.selectionText ? (
            <div className="hi0-browser-menu__divider" role="separator" />
          ) : null}

          <button
            type="button"
            role="menuitem"
            className="hi0-browser-menu__item"
            disabled={!activeTab?.canGoBack}
            onClick={() => {
              onDismissContextMenu?.();
              if (activeTab) onHistory(activeTab.id, 'back');
            }}
          >
            <ChevronLeft size={13.5} strokeWidth={1.85} aria-hidden="true" />
            <span className="hi0-browser-menu__item-label">{t('browser.back')}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="hi0-browser-menu__item"
            disabled={!activeTab?.canGoForward}
            onClick={() => {
              onDismissContextMenu?.();
              if (activeTab) onHistory(activeTab.id, 'forward');
            }}
          >
            <ChevronRight size={13.5} strokeWidth={1.85} aria-hidden="true" />
            <span className="hi0-browser-menu__item-label">{t('browser.forward')}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="hi0-browser-menu__item"
            disabled={!activeTab}
            onClick={() => {
              onDismissContextMenu?.();
              if (activeTab) onHistory(activeTab.id, 'reload');
            }}
          >
            <RotateCw size={13} strokeWidth={1.85} aria-hidden="true" />
            <span className="hi0-browser-menu__item-label">{t('common.refresh')}</span>
          </button>
        </div>
      ) : null}

      {/* Inline Omnibar Error Feedback (never silently swallow !res.ok) */}
      {navigationError ? (
        <div className="hi0-browser-nav-error" role="alert">
          <AlertCircle size={13.5} className="hi0-browser-nav-error__icon" aria-hidden="true" />
          <span className="hi0-browser-nav-error__text">{navigationError}</span>
          {onDismissNavigationError ? (
            <button
              type="button"
              className="hi0-browser-nav-error__close"
              aria-label={t('common.close')}
              onClick={onDismissNavigationError}
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Direct edge-to-edge live browser surface or Niri scrollable horizontal strip / overview */}
      <div className="hi0-browser-viewport" data-layout={effectiveLayout}>
        {showInstallGuide ? (
          <div className="hi0-browser-guide" role="region" aria-label={t('browser.installGuide.title')}>
            <div className="hi0-browser-guide__card">
              <div className="hi0-browser-guide__icon" aria-hidden="true">
                <Globe size={24} strokeWidth={1.7} />
              </div>
              <h2 className="hi0-browser-guide__title">{t('browser.installGuide.title')}</h2>
              <p className="hi0-browser-guide__body">
                {unavailableReason === 'launch_failed'
                  ? t('browser.installGuide.launchFailed')
                  : t('browser.installGuide.body')}
              </p>
              <div className="hi0-browser-guide__links">
                {HOST_BROWSER_INSTALL_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="hi0-browser-guide__btn"
                    onClick={() => openExternal(opt.url)}
                  >
                    <span>{opt.label}</span>
                    <ExternalLink size={12.5} aria-hidden="true" />
                  </button>
                ))}
              </div>
              {onRetryAvailability ? (
                <button
                  type="button"
                  className="hi0-browser-guide__recheck"
                  disabled={rechecking}
                  onClick={() => {
                    setRechecking(true);
                    Promise.resolve(onRetryAvailability()).finally(() => setRechecking(false));
                  }}
                >
                  <RefreshCw size={13} className={rechecking ? 'hi0-spin' : undefined} aria-hidden="true" />
                  <span>{t('browser.installGuide.recheck')}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : focusedDeliverable && spatialDeliverable ? (
          <div className="hi0-spatial-deliverable-focus-stage">
            <SpatialDeliverableCard
              deliverable={spatialDeliverable}
              mode="focused"
              liveTabUrls={liveTabUrls}
              onToggleFocus={() => {
                onFocus();
                setFocusedDeliverable(false);
              }}
              onDismiss={() => {
                setFocusedDeliverable(false);
                onDismissSpatialDeliverable?.(spatialDeliverable.outputId);
              }}
              onHoverSourceUrl={setLocalHoveredSourceUrl}
              onOpenSourceUrl={(url) => {
                const matchedId = matchBrowserTabBySourceUrl(tabs, url, {
                  allowHostFallback: false,
                });
                if (matchedId) {
                  setFocusedDeliverable(false);
                  onSelectTab(matchedId);
                  setPreferredLayout('single');
                  return;
                }
                if (onOpenDeliverableSourceUrl) {
                  setFocusedDeliverable(false);
                  onOpenDeliverableSourceUrl(url);
                  return;
                }
                onNewTab(url);
              }}
            />
          </div>
        ) : (
          <>
            <div
              ref={stageTrackRef}
              className="hi0-browser-stage-track"
              data-layout={effectiveLayout}
              data-panning={isCanvasPanning ? 'true' : undefined}
              onPointerDown={handleCanvasPointerDown}
            >
              <div
                className="hi0-browser-canvas-world"
                data-layout={effectiveLayout}
                data-panning={isCanvasPanning ? 'true' : undefined}
                style={
                  effectiveLayout === 'overview'
                    ? {
                        width: `${spatialLayout.worldWidth}px`,
                        height: `${spatialLayout.worldHeight}px`,
                        transform: `translate3d(${activeCamera.translateX}px, ${activeCamera.translateY}px, 0) scale(${activeCamera.scale})`,
                      }
                    : undefined
                }
              >
                {effectiveLayout === 'overview'
                  ? tabs.map((tab, idx) => {
                      const card = spatialLayout.cards.find((item) => item.tabId === tab.id);
                      if (!card) return null;
                      const isActive = tab.id === activeTab?.id;
                      const isHighlighted = tab.id === highlightedTabId;
                      const isAiActive = aiActiveTabIds.has(tab.id);
                      const isReceded = card.spotlightRole === 'reference';
                      const isRecededHovered = isReceded && hoveredRecededTabId === tab.id;
                      const cardScale = card.cardScale ?? 1;
                      const tabDisplay = splitDisplayUrl(tab.url);
                      const tabIsNew = tabDisplay.kind === 'new-tab';
                      const hostLabel = tabIsNew ? t('browser.newTab') : tabDisplay.host;
                      const tabLabel = tabIsNew
                        ? t('browser.newTab')
                        : tab.title || tabDisplay.host || t('browser.newTab');
                      const headerScale = Math.max(0.24, spatialLayout.headerCounterScale * cardScale);
                      return (
                        <article
                          key={tab.id}
                          className="hi0-browser-spatial-card"
                          data-active={String(isActive)}
                          data-ai-active={isAiActive ? 'true' : undefined}
                          data-spotlight-receded={isReceded ? 'true' : undefined}
                          data-spotlight-hovered={isRecededHovered ? 'true' : undefined}
                          data-source-highlighted={isHighlighted ? 'true' : undefined}
                          data-tab-id={tab.id}
                          data-col-index={idx}
                          style={{
                            left: `${card.x}px`,
                            top: `${card.y}px`,
                            width: `${card.width}px`,
                            height: `${card.height}px`,
                            ...(cardScale !== 1
                              ? {
                                  transform: `scale(${cardScale})`,
                                  transformOrigin: '0 0',
                                }
                              : {}),
                          }}
                          onPointerEnter={isReceded ? () => setHoveredRecededTabId(tab.id) : undefined}
                          onPointerLeave={
                            isReceded
                              ? () => setHoveredRecededTabId((prev) => (prev === tab.id ? null : prev))
                              : undefined
                          }
                        >
                          <div
                            className="hi0-browser-spatial-card__head-slot"
                            style={{ height: `${card.headerHeight}px` }}
                          >
                            <header
                              className="hi0-browser-spatial-card__head"
                              style={{
                                width: `${Math.round(card.width * headerScale)}px`,
                                height: `${SPATIAL_WINDOW_BASE_HEADER_HEIGHT}px`,
                                transform: `scale(${(1 / headerScale).toFixed(4)})`,
                              }}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                onFocus();
                                if (!isActive) {
                                  onSelectTab(tab.id);
                                }
                                setPreferredLayout('single');
                              }}
                            >
                              <span className="hi0-browser-niri-col__index" aria-hidden="true">
                                {card.index + 1}
                              </span>
                              <TabFavicon url={tab.url} loading={Boolean(tab.loading)} size={13} />
                              <span className="hi0-browser-niri-col__host">{hostLabel}</span>
                              {!tabIsNew && tab.title && tab.title !== hostLabel ? (
                                <span className="hi0-browser-niri-col__title">{tab.title}</span>
                              ) : null}
                              <span className="hi0-browser-niri-col__spacer" />
                              <span className="hi0-browser-spatial-card__zoom" aria-hidden="true">
                                <Maximize2 size={11.5} strokeWidth={1.9} />
                              </span>
                              <button
                                type="button"
                                className="hi0-browser-niri-col__close"
                                aria-label={t('browser.closeTabAria', { title: tabLabel })}
                                title={t('common.close')}
                                onPointerDown={(ev) => ev.stopPropagation()}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  onCloseTab(tab.id);
                                }}
                              >
                                <X size={12} strokeWidth={2} />
                              </button>
                            </header>
                          </div>

                          <div
                            className="hi0-browser-spatial-card__body"
                            style={{
                              width: `${card.bodyWidth}px`,
                              height: `${card.bodyHeight}px`,
                            }}
                          >
                            {!isActive ? (
                              <button
                                type="button"
                                className="hi0-browser-niri-col__activate"
                                aria-label={t('browser.layout.activateHint', { title: tabLabel })}
                                title={t('browser.layout.activateHint', { title: tabLabel })}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  onSelectTab(tab.id);
                                  setPreferredLayout('single');
                                }}
                              >
                                <NiriColumnPreview
                                  tab={tab}
                                  tabLabel={tabLabel}
                                  hostLabel={hostLabel}
                                  isNewTabUrl={tabIsNew}
                                />
                              </button>
                            ) : null}
                          </div>
                        </article>
                      );
                    })
                  : null}

                {effectiveLayout === 'overview' && spatialDeliverable && deliverableSpatialCard ? (
                  <SpatialDeliverableCard
                    deliverable={spatialDeliverable}
                    mode="tile"
                    placement={deliverableSpatialCard}
                    headerCounterScale={spatialLayout.headerCounterScale}
                    liveTabUrls={liveTabUrls}
                    onToggleFocus={() => {
                      onFocus();
                      setFocusedDeliverable(true);
                    }}
                    onDismiss={() => {
                      onDismissSpatialDeliverable?.(spatialDeliverable.outputId);
                    }}
                    onHoverSourceUrl={setLocalHoveredSourceUrl}
                    onOpenSourceUrl={(url) => {
                      const matchedId = matchBrowserTabBySourceUrl(tabs, url, {
                        allowHostFallback: false,
                      });
                      if (matchedId) {
                        onSelectTab(matchedId);
                        setPreferredLayout('single');
                        return;
                      }
                      if (onOpenDeliverableSourceUrl) {
                        onOpenDeliverableSourceUrl(url);
                        return;
                      }
                      onNewTab(url);
                    }}
                  />
                ) : null}

                <div
                  ref={viewportRef}
                  className="hi0-browser-live-slot"
                  data-layout={effectiveLayout}
                  data-spotlight-receded={
                    effectiveLayout === 'overview' && activeSpatialCard?.spotlightRole === 'reference'
                      ? 'true'
                      : undefined
                  }
                  data-spotlight-hovered={
                    effectiveLayout === 'overview' &&
                    activeSpatialCard?.spotlightRole === 'reference' &&
                    activeTab &&
                    (hoveredRecededTabId === activeTab.id ||
                      highlightedTabId === activeTab.id ||
                      aiActiveTabIds.has(activeTab.id))
                      ? 'true'
                      : undefined
                  }
                  data-ready={String(
                    (effectiveLayout === 'single' && Boolean(activeTab)) ||
                      activeSpatialCard !== null,
                  )}
                  style={
                    effectiveLayout === 'overview' && activeSpatialCard
                      ? {
                          left: `${activeSpatialCard.x}px`,
                          top: `${activeSpatialCard.bodyY}px`,
                          width: `${activeSpatialCard.bodyWidth}px`,
                          height: `${activeSpatialCard.bodyHeight}px`,
                          ...(activeSpatialCard.cardScale && activeSpatialCard.cardScale !== 1
                            ? {
                                transform: `scale(${activeSpatialCard.cardScale})`,
                                transformOrigin: '0 0',
                              }
                            : {}),
                        }
                      : undefined
                  }
                  onPointerEnter={
                    effectiveLayout === 'overview' &&
                    activeSpatialCard?.spotlightRole === 'reference' &&
                    activeTab
                      ? () => setHoveredRecededTabId(activeTab.id)
                      : undefined
                  }
                  onPointerLeave={
                    effectiveLayout === 'overview' &&
                    activeSpatialCard?.spotlightRole === 'reference' &&
                    activeTab
                      ? () =>
                          setHoveredRecededTabId((prev) => (prev === activeTab.id ? null : prev))
                      : undefined
                  }
                >
                  {viewportSlot}

                  {effectiveLayout === 'overview' && activeTab ? (
                    <button
                      type="button"
                      className="hi0-browser-spatial-live-zoom"
                      aria-label={t('browser.layout.activateHint', {
                        title: activeTab.title || display.host || t('browser.newTab'),
                      })}
                      title={t('browser.layout.activateHint', {
                        title: activeTab.title || display.host || t('browser.newTab'),
                      })}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onFocus();
                        setPreferredLayout('single');
                      }}
                    />
                  ) : null}

                  {/* Minimalist New Tab Start Surface: ONLY the large centered search/URL box */}
                  {showNewTabOverlay ? (
                    <div
                      className="hi0-browser-newtab"
                      onPointerDown={() => onFocus()}
                    >
                    <form
                      className="hi0-browser-newtab__form"
                      onSubmit={handleSubmitNewTabSearch}
                      onPointerDown={(ev) => ev.stopPropagation()}
                    >
                      <label htmlFor={newTabInputId} className="hi0-sr-only">
                        {t('browser.urlPlaceholder')}
                      </label>
                      <span className="hi0-browser-newtab__icon" aria-hidden="true">
                        <Search size={17} strokeWidth={1.9} />
                      </span>
                      <input
                        id={newTabInputId}
                        ref={newTabInputRef}
                        type="text"
                        className="hi0-browser-newtab__input"
                        value={newTabQuery}
                        placeholder={t('browser.urlPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(ev) => {
                          setNewTabQuery(ev.target.value);
                          if (navigationError) onDismissNavigationError?.();
                        }}
                        onKeyDown={(ev) => {
                          ev.stopPropagation();
                          if (ev.key === 'Enter' && isImeConfirmKey(ev)) {
                            ev.preventDefault();
                          }
                        }}
                        onKeyUp={(ev) => ev.stopPropagation()}
                      />
                      <button
                        type="submit"
                        className="hi0-browser-newtab__submit"
                        data-ready={String(newTabQuery.trim().length > 0)}
                        aria-label={t('browser.go')}
                        title={t('browser.go')}
                      >
                        <ArrowRight size={15} strokeWidth={2.1} aria-hidden="true" />
                      </button>
                    </form>
                  </div>
                ) : null}

                {viewportOverlay}
              </div>
              </div>
            </div>

            {/* Ephemeral Download Complete Pill */}
            {visibleDownload ? (
              <div
                className="hi0-browser-download-toast"
                role="status"
                aria-live="polite"
                onPointerDown={(ev) => ev.stopPropagation()}
              >
                <CheckCircle2
                  size={14}
                  strokeWidth={2}
                  className="hi0-browser-download-toast__icon"
                  aria-hidden="true"
                />
                <span className="hi0-browser-download-toast__text" title={visibleDownload.filename}>
                  {t('browser.downloadedFile', { name: visibleDownload.filename })}
                </span>
                <button
                  type="button"
                  className="hi0-browser-download-toast__close"
                  aria-label={t('common.close')}
                  onClick={() => setVisibleDownload(null)}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>

      {!maximized && !isFullscreenOverview && (
        <>
          <div className="hi0-browser-resize hi0-browser-resize--e" onPointerDown={startResize('e')} />
          <div className="hi0-browser-resize hi0-browser-resize--w" onPointerDown={startResize('w')} />
          <div className="hi0-browser-resize hi0-browser-resize--s" onPointerDown={startResize('s')} />
          <div className="hi0-browser-resize hi0-browser-resize--se" onPointerDown={startResize('se')} />
          <div className="hi0-browser-resize hi0-browser-resize--sw" onPointerDown={startResize('sw')} />
        </>
      )}
    </div>
  );
}
