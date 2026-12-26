import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  Globe,
  Layers,
  LayoutGrid,
  Link2,
  Lock,
  Maximize2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { AppIcon } from '../AppIcon';
import { ChromeButton, DropdownMenu } from '../ui';
import { ModalSuspenseFallback } from './ModalSuspenseFallback';
import { t, useI18n } from '../i18n';
import { createRafCoalescer } from '../window-layout';
import { useActionFeedback } from '../lib/action-feedback';
import { copyTextToClipboard } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import {
  buildWindowActionMenuItems,
  computeNudgedWindowRect,
  computeResizedWindowRect,
} from '../lib/window-actions';
import type { ContextMenuState } from '../SystemContextMenu';
import { computeSnapRect, type SnapSide } from '../window-layout';
import {
  buildBrowserTabSnapshotUrl,
  isNewTabBrowserUrl,
  makeSpatialWaylandCardId,
  NEW_TAB_PATH_RE,
  resolveEffectiveBrowserLayoutMode,
  type BrowserContextMenuState,
  type BrowserHistoryAction,
  type BrowserRect,
  type BrowserStageLayoutMode,
  type BrowserTabItem,
  type SpatialWaylandCardItem,
  type WaylandCanvasProjection,
  type WaylandCardScreenPlacement,
} from './hi0-browser-helpers';
import type {
  HostBrowserDownloadNotice,
  HostBrowserUnavailableReason,
} from './host-browser-helpers';
import {
  makeSpatialDeliverableCardId,
  useLiveCanvasActivity,
  type SpatialDeliverableItem,
} from '../managed-agent/spatial-deliverable-store';
import {
  resolveDeliverableCardDimensions,
  SpatialDeliverableCard,
} from './SpatialDeliverableCard';
import type { SpatialTaskWindowData } from './SpatialTaskWindowCard';

const SPATIAL_TASK_WINDOW_CARD_ID = '__hi0_task__:active';
const LazySpatialTaskWindowCard = lazy(() =>
  import('./SpatialTaskWindowCard').then((mod) => ({ default: mod.SpatialTaskWindowCard })),
);
import {
  computeNiriStripLayout,
  computeSpatialCanvasLayout,
  computeSpatialWorkArea,
  computeSpotlightCanvasLayout,
  isCameraAtFitAll,
  matchBrowserTabBySourceUrl,
  panSpatialCamera,
  resolveOptimalSafeInsetsForObstacle,
  SPATIAL_MAX_ZOOM,
  SPATIAL_MIN_ZOOM,
  SPATIAL_NIRI_STRIP_GAP,
  SPATIAL_NIRI_STRIP_HEADER_HEIGHT,
  SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
  SPATIAL_WINDOW_BODY_HEIGHT,
  SPATIAL_WINDOW_BODY_WIDTH,
  zoomSpatialCameraAtPoint,
  type MatchBrowserTabOptions,
  type NiriStripLayoutOptions,
  type SpatialCanvasCamera,
  type SpatialCanvasLayout,
  type SpatialCardDimensions,
  type SpatialSafeInsets,
  type SpatialWindowPlacement,
  type ViewportObstacleBox,
} from './spatial-browser-canvas';
import './hi0-browser.css';

export {
  buildBrowserTabSnapshotUrl,
  computeNiriStripLayout,
  computeSpatialCanvasLayout,
  computeSpatialWorkArea,
  computeSpotlightCanvasLayout,
  isCameraAtFitAll,
  isNewTabBrowserUrl,
  makeSpatialWaylandCardId,
  matchBrowserTabBySourceUrl,
  panSpatialCamera,
  resolveEffectiveBrowserLayoutMode,
  resolveOptimalSafeInsetsForObstacle,
  SPATIAL_MAX_ZOOM,
  SPATIAL_MIN_ZOOM,
  SPATIAL_NIRI_STRIP_GAP,
  SPATIAL_NIRI_STRIP_HEADER_HEIGHT,
  SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
  SPATIAL_WINDOW_BODY_HEIGHT,
  SPATIAL_WINDOW_BODY_WIDTH,
  zoomSpatialCameraAtPoint,
  type BrowserContextMenuState,
  type BrowserHistoryAction,
  type BrowserRect,
  type BrowserStageLayoutMode,
  type BrowserTabItem,
  type MatchBrowserTabOptions,
  type NiriStripLayoutOptions,
  type SpatialCanvasCamera,
  type SpatialCanvasLayout,
  type SpatialSafeInsets,
  type SpatialWaylandCardItem,
  type SpatialWindowPlacement,
  type ViewportObstacleBox,
  type WaylandCanvasProjection,
  type WaylandCardScreenPlacement,
};

export interface Hi0BrowserWindowProps {
  tabs: BrowserTabItem[];
  activeTabId: string | null;
  rect: BrowserRect;
  maximized: boolean;
  focused: boolean;
  agentControlActive?: boolean;
  awaitingHuman?: boolean;
  zIndex: number;
  lastDownload?: HostBrowserDownloadNotice | null;
  contextMenu?: BrowserContextMenuState | null;
  onDismissContextMenu?: () => void;
  onOpenContextMenu?: (menu: ContextMenuState) => void;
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
  /** Multiple concurrent Intelligent UI / HTML interactive cards coexisting on the Spatial Canvas. */
  spatialDeliverables?: readonly SpatialDeliverableItem[];
  onDismissSpatialDeliverable?: (outputId?: string) => void;
  onOpenDeliverableSourceUrl?: (url: string) => void;
  /** Optional window-level live agent Task Card sharing the Unified Spatial Canvas strip. */
  spatialTaskWindow?: SpatialTaskWindowData | null;
  /** Co-equal Wayland desktop app cards (Terminal, VS Code, LibreOffice, etc.) on the Unified Spatial Canvas. */
  waylandCards?: readonly SpatialWaylandCardItem[];
  /** When non-null in `single` Spotlight mode, renders this Wayland app card instead of the active browser tab. */
  focusedWaylandKey?: string | null;
  onFocusWaylandCard?: (key: string) => void;
  onCloseWaylandCard?: (key: string) => void;
  onExitWaylandFocusToOverview?: () => void;
  onWaylandProjectionChange?: (projection: WaylandCanvasProjection) => void;
  /** True on the Unified Spatial Stage (centers Spotlight cards, hides legacy minimize/resize handles). */
  spatialStageMode?: boolean;
}

const DEDICATED_PREVIEW_PATH_RE = /^\/preview\/[^/]+\/(.+)$/;
const LEGACY_SPACE_PREVIEW_PATH_RE = /^\/api\/space-preview\/[^/]+\/(.+)$/;
const DEV_PORT_PROXY_HOST_RE = /^(\d+)\.hi0\.localhost$/i;
const NAMED_DEV_PORT_PROXY_HOST_RE = /^([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)\.hi0\.localhost$/i;
const AUTOMATED_SERP_HOST_RE = /(?:^|\.)duckduckgo\.com$/i;

export function extractAutomatedSerpQuery(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (!AUTOMATED_SERP_HOST_RE.test(u.hostname.toLowerCase())) {
      return null;
    }
    const q = (u.searchParams.get('q') ?? '').replace(/\s+/g, ' ').trim();
    return q ? q.slice(0, 140) : null;
  } catch {
    return null;
  }
}

const HOST_BROWSER_INSTALL_OPTIONS = [
  { id: 'chrome', label: 'Google Chrome', url: 'https://www.google.com/chrome/' },
  { id: 'edge', label: 'Microsoft Edge', url: 'https://www.microsoft.com/edge' },
  { id: 'brave', label: 'Brave', url: 'https://brave.com/download/' },
] as const;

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

function isImeConfirmKey(ev: React.KeyboardEvent): boolean {
  return ev.nativeEvent.isComposing || ev.keyCode === 229;
}

function formatCardScreenTransform(
  card: SpatialWindowPlacement,
  camera: SpatialCanvasCamera,
): string {
  const cScale = card.cardScale ?? 1;
  const sx = camera.translateX + card.x * camera.scale;
  const sy = camera.translateY + card.y * camera.scale;
  const s = camera.scale * cScale;
  return `translate3d(${sx.toFixed(2)}px, ${sy.toFixed(2)}px, 0) scale(${s.toFixed(5)})`;
}

function formatBodyScreenTransform(
  card: SpatialWindowPlacement,
  camera: SpatialCanvasCamera,
): string {
  const cScale = card.cardScale ?? 1;
  const sx = camera.translateX + card.x * camera.scale;
  const sy = camera.translateY + card.bodyY * camera.scale;
  const s = camera.scale * cScale;
  return `translate3d(${sx.toFixed(2)}px, ${sy.toFixed(2)}px, 0) scale(${s.toFixed(5)})`;
}

function NiriColumnPreview({
  tab,
  tabLabel,
  hostLabel,
  isNewTabUrl,
  maskedSerpQuery = null,
}: {
  tab: BrowserTabItem;
  tabLabel: string;
  hostLabel: string;
  isNewTabUrl: boolean;
  maskedSerpQuery?: string | null;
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
    if (
      seq !== 0 ||
      retrySeqZero >= 1 ||
      failedKey !== snapshotKey ||
      isNewTabUrl ||
      Boolean(maskedSerpQuery)
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      setRetrySeqZero(1);
    }, 1_100);
    return () => window.clearTimeout(timer);
  }, [failedKey, isNewTabUrl, maskedSerpQuery, retrySeqZero, seq, snapshotKey]);

  const canAttemptSnapshot =
    !isNewTabUrl &&
    !maskedSerpQuery &&
    failedKey !== snapshotKey &&
    (seq > 0 || !tab.loading);
  const baseSrc = canAttemptSnapshot ? buildBrowserTabSnapshotUrl(tab) : null;
  const snapshotSrc = baseSrc && retrySeqZero > 0 ? `${baseSrc}&r=${retrySeqZero}` : baseSrc;
  const showImage = Boolean(snapshotSrc) && loadedKey === snapshotKey;

  if (isNewTabUrl && !maskedSerpQuery) {
    return (
      <div className="hi0-browser-niri-preview">
        <div className="hi0-browser-newtab" aria-hidden="true">
          <div className="hi0-browser-newtab__form">
            <span className="hi0-browser-newtab__icon">
              <Search size={17} strokeWidth={1.9} />
            </span>
            <span className="hi0-browser-newtab__input hi0-browser-newtab__input--placeholder">
              {t('browser.urlPlaceholder')}
            </span>
            <span className="hi0-browser-newtab__submit" data-ready="false">
              <ArrowRight size={15} strokeWidth={2.1} />
            </span>
          </div>
        </div>
      </div>
    );
  }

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
            {maskedSerpQuery ? (
              <Search size={18} strokeWidth={1.9} />
            ) : (
              <TabFavicon url={tab.url} loading={Boolean(tab.loading)} size={18} />
            )}
          </span>
          <span className="hi0-browser-niri-placeholder__host">
            {maskedSerpQuery || hostLabel}
          </span>
          {(maskedSerpQuery || tab.loading ? t('browser.layout.loadingPreview') : tabLabel) !==
          (maskedSerpQuery || hostLabel) ? (
            <span className="hi0-browser-niri-placeholder__title">
              {maskedSerpQuery || tab.loading ? t('browser.layout.loadingPreview') : tabLabel}
            </span>
          ) : null}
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
  awaitingHuman = false,
  zIndex,
  lastDownload = null,
  contextMenu = null,
  onDismissContextMenu,
  onOpenContextMenu,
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
  spatialDeliverables,
  onDismissSpatialDeliverable,
  onOpenDeliverableSourceUrl,
  spatialTaskWindow = null,
  waylandCards = [],
  focusedWaylandKey = null,
  onFocusWaylandCard,
  onCloseWaylandCard,
  onExitWaylandFocusToOverview,
  onWaylandProjectionChange,
  spatialStageMode = false,
}: Hi0BrowserWindowProps) {
  const { t } = useI18n();
  const { notifyWarning } = useActionFeedback();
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
  const [focusedDeliverableId, setFocusedDeliverableId] = useState<string | null>(null);
  const [focusedTaskWindow, setFocusedTaskWindow] = useState<boolean>(false);
  const [switcherClockMs, setSwitcherClockMs] = useState<number>(() => Date.now());
  const [localHoveredSourceUrl, setLocalHoveredSourceUrl] = useState<string | null>(null);
  const [hoveredRecededTabId, setHoveredRecededTabId] = useState<string | null>(null);
  const [measuredStageSize, setMeasuredStageSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const liveCanvasActivity = useLiveCanvasActivity();

  const effectiveDeliverables = useMemo<readonly SpatialDeliverableItem[]>(() => {
    if (spatialDeliverables && spatialDeliverables.length > 0) return spatialDeliverables;
    return spatialDeliverable ? [spatialDeliverable] : [];
  }, [spatialDeliverable, spatialDeliverables]);

  const focusedDeliverableItem = useMemo(
    () =>
      focusedDeliverableId
        ? (effectiveDeliverables.find((item) => item.outputId === focusedDeliverableId) ?? null)
        : null,
    [effectiveDeliverables, focusedDeliverableId],
  );
  const focusedDeliverable = Boolean(focusedDeliverableItem);
  const hasTaskWindow = Boolean(spatialTaskWindow);
  const hasDeliverableCard = effectiveDeliverables.length > 0;
  const focusedWaylandCard = useMemo(
    () =>
      focusedWaylandKey
        ? (waylandCards.find((item) => item.key === focusedWaylandKey) ?? null)
        : (tabs.length === 0 && !hasDeliverableCard && !hasTaskWindow && waylandCards.length === 1
            ? (waylandCards[0] ?? null)
            : null),
    [focusedWaylandKey, hasDeliverableCard, hasTaskWindow, tabs.length, waylandCards],
  );
  const totalCanvasCards =
    tabs.length + waylandCards.length + effectiveDeliverables.length + (hasTaskWindow ? 1 : 0);
  const resolvedPreferredLayout =
    preferredLayoutMode !== undefined ? preferredLayoutMode : internalPreferredLayout;
  const effectiveLayout: 'overview' | 'single' = spatialStageMode
    ? resolvedPreferredLayout === 'overview' && totalCanvasCards >= 2
      ? 'overview'
      : 'single'
    : resolveEffectiveBrowserLayoutMode(
        tabs.length,
        resolvedPreferredLayout,
        hasDeliverableCard || hasTaskWindow,
        waylandCards.length,
      );
  const isWaylandSpotlight =
    effectiveLayout === 'single' &&
    !focusedDeliverable &&
    !(focusedTaskWindow && hasTaskWindow) &&
    focusedWaylandCard !== null;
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
  const contextMenuPriorFocusRef = useRef<HTMLElement | null>(null);
  const stageTrackRef = useRef<HTMLDivElement>(null);
  const canvasWorldRef = useRef<HTMLDivElement>(null);
  const prevTabCountRef = useRef<number>(tabs.length);
  const orderedCardIdsRef = useRef<string[]>([]);
  const prevFocusedStripCardIdRef = useRef<string | null>(null);
  const prevProjectedWaylandKeysRef = useRef<Set<string>>(new Set());
  const prevProjectedCameraRef = useRef<SpatialCanvasCamera | null>(null);
  const prevFrameSnapshotRef = useRef<{
    camera: SpatialCanvasCamera;
    cardsById: Map<string, SpatialWindowPlacement>;
    activeTabId: string | null;
  } | null>(null);
  const stripWheelCooldownUntilRef = useRef<number>(0);
  const knownDeliverableIdsRef = useRef<Set<string>>(
    new Set(effectiveDeliverables.map((item) => item.outputId)),
  );

  const activeTab = tabs.find((item) => item.id === activeTabId) ?? tabs[0] ?? null;

  const display = splitDisplayUrl(activeTab?.url ?? '');
  const showInstallGuide =
    Boolean(unavailableReason) &&
    tabs.length === 0 &&
    waylandCards.length === 0 &&
    !hasDeliverableCard &&
    !hasTaskWindow;
  const isFullscreenOverview = effectiveLayout === 'overview' && !showInstallGuide;
  const isSpatialContinuousStage = spatialStageMode && !showInstallGuide;
  const isFullscreenStage = isSpatialContinuousStage || isFullscreenOverview;
  const isNiriStripMode = isSpatialContinuousStage && effectiveLayout === 'single';
  const isActiveTabMaskedSerp =
    effectiveLayout === 'overview' && Boolean(extractAutomatedSerpQuery(activeTab?.url));
  const isNewTab =
    !showInstallGuide &&
    Boolean(activeTab) &&
    isNewTabBrowserUrl(activeTab?.url);
  const showNewTabOverlay = isNewTab && !agentControlActive;
  const isLoading = !isWaylandSpotlight && Boolean(activeTab?.loading);

  const fallbackStageSize = useMemo(() => {
    if (isFullscreenStage) {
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
    const chromeH = 44;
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
  }, [isFullscreenStage, maximized, rect.height, rect.width]);

  const effectiveStageSize = measuredStageSize ?? fallbackStageSize;
  const singleSpotlightDeliverable =
    effectiveDeliverables.length === 1 ? (effectiveDeliverables[0] ?? null) : null;
  const isSpotlightLayout =
    !spatialStageMode &&
    effectiveLayout === 'overview' &&
    waylandCards.length === 0 &&
    Boolean(
      singleSpotlightDeliverable &&
        (singleSpotlightDeliverable.document !== null || tabs.length === 0),
    );
  const focusedStripCardId = useMemo(() => {
    if (focusedTaskWindow && hasTaskWindow) {
      return SPATIAL_TASK_WINDOW_CARD_ID;
    }
    if (focusedDeliverableItem) {
      return makeSpatialDeliverableCardId(focusedDeliverableItem.outputId);
    }
    if (focusedWaylandCard) {
      return focusedWaylandCard.cardId;
    }
    if (activeTab) {
      return activeTab.id;
    }
    if (waylandCards[0]) {
      return waylandCards[0].cardId;
    }
    if (effectiveDeliverables[0]) {
      return makeSpatialDeliverableCardId(effectiveDeliverables[0].outputId);
    }
    if (hasTaskWindow) {
      return SPATIAL_TASK_WINDOW_CARD_ID;
    }
    return null;
  }, [
    activeTab,
    effectiveDeliverables,
    focusedDeliverableItem,
    focusedTaskWindow,
    focusedWaylandCard,
    hasTaskWindow,
    waylandCards,
  ]);

  const canvasCardIds = useMemo(() => {
    const rawIds = [
      ...(hasTaskWindow ? [SPATIAL_TASK_WINDOW_CARD_ID] : []),
      ...tabs.map((item) => item.id),
      ...waylandCards.map((item) => item.cardId),
      ...effectiveDeliverables.map((item) => makeSpatialDeliverableCardId(item.outputId)),
    ];
    if (!spatialStageMode) {
      return rawIds;
    }
    const activeSet = new Set(rawIds);
    const kept = orderedCardIdsRef.current.filter((id) => activeSet.has(id));
    const keptSet = new Set(kept);
    const added = rawIds.filter((id) => !keptSet.has(id));
    if (added.length > 0) {
      const anchorId = prevFocusedStripCardIdRef.current;
      const anchorIdx = anchorId ? kept.indexOf(anchorId) : -1;
      if (anchorIdx >= 0) {
        kept.splice(anchorIdx + 1, 0, ...added);
      } else {
        kept.push(...added);
      }
    }
    orderedCardIdsRef.current = kept;
    return kept;
  }, [effectiveDeliverables, hasTaskWindow, spatialStageMode, tabs, waylandCards]);

  useEffect(() => {
    if (focusedStripCardId) {
      prevFocusedStripCardIdRef.current = focusedStripCardId;
    }
  }, [focusedStripCardId]);

  const intrinsicDeliverableDims = useMemo(() => {
    const map = new Map<string, SpatialCardDimensions>();
    for (const item of effectiveDeliverables) {
      if (spatialStageMode) {
        // On Unified Spatial Stage, ONLY pure image cards with mismatched natural aspect ratios adapt
        // their frame; HTML reports & dashboards match Chromium/Wayland unified window sizing 1:1.
        if (item.kind === 'image' && item.naturalWidth && item.naturalHeight) {
          map.set(makeSpatialDeliverableCardId(item.outputId), {
            width: item.naturalWidth,
            height: item.naturalHeight,
            windowless: false,
            aspectAdaptive: true,
          });
        }
        continue;
      }
      const dims = resolveDeliverableCardDimensions(item);
      map.set(makeSpatialDeliverableCardId(item.outputId), {
        width: dims.width,
        height: dims.height,
        windowless: true,
      });
    }
    return map;
  }, [effectiveDeliverables, spatialStageMode]);

  const stripReferenceLayout = useMemo(() => {
    if (!spatialStageMode) return null;
    return computeNiriStripLayout(canvasCardIds, focusedStripCardId, effectiveStageSize, {
      safeInsets: canvasSafeInsets,
      cardDimensions: intrinsicDeliverableDims,
      expandedWide: maximized,
    });
  }, [
    canvasCardIds,
    canvasSafeInsets,
    effectiveStageSize,
    focusedStripCardId,
    intrinsicDeliverableDims,
    maximized,
    spatialStageMode,
  ]);

  const deliverableCardDimensions = useMemo(() => {
    const map = new Map<string, SpatialCardDimensions>();
    if (spatialStageMode && stripReferenceLayout) {
      for (const c of stripReferenceLayout.cards) {
        const intrinsic = intrinsicDeliverableDims.get(c.tabId);
        map.set(c.tabId, {
          width: c.bodyWidth,
          height: c.bodyHeight,
          windowless: Boolean(intrinsic?.windowless),
          ...(intrinsic?.aspectAdaptive ? { aspectAdaptive: true } : {}),
        });
      }
      return map;
    }
    for (const w of waylandCards) {
      map.set(w.cardId, {
        width: w.bodyWidth,
        height: w.bodyHeight,
        windowless: false,
      });
    }
    for (const [id, dims] of intrinsicDeliverableDims.entries()) {
      map.set(id, dims);
    }
    return map;
  }, [
    intrinsicDeliverableDims,
    spatialStageMode,
    stripReferenceLayout,
    waylandCards,
  ]);

  const spatialLayout = useMemo(() => {
    if (isNiriStripMode && stripReferenceLayout) {
      return stripReferenceLayout;
    }
    const rigidOptions = spatialStageMode
      ? {
          fixedHeaderHeight: SPATIAL_NIRI_STRIP_HEADER_HEIGHT,
          cardDimensions: deliverableCardDimensions,
        }
      : undefined;
    if (isSpotlightLayout && singleSpotlightDeliverable) {
      const heroId = makeSpatialDeliverableCardId(singleSpotlightDeliverable.outputId);
      const orderedSourceTabIds = canvasCardIds.filter((id) =>
        tabs.some((tab) => tab.id === id),
      );
      return computeSpotlightCanvasLayout(
        orderedSourceTabIds,
        heroId,
        effectiveStageSize,
        canvasSafeInsets,
        deliverableCardDimensions.get(heroId) ?? null,
        rigidOptions,
      );
    }
    return computeSpatialCanvasLayout(
      canvasCardIds,
      effectiveStageSize,
      canvasSafeInsets,
      deliverableCardDimensions,
      rigidOptions,
    );
  }, [
    canvasCardIds,
    canvasSafeInsets,
    deliverableCardDimensions,
    effectiveStageSize,
    isNiriStripMode,
    isSpotlightLayout,
    singleSpotlightDeliverable,
    spatialStageMode,
    stripReferenceLayout,
    tabs,
  ]);
  const deliverableCardsByOutputId = useMemo(() => {
    const map = new Map<string, SpatialWindowPlacement>();
    for (const item of effectiveDeliverables) {
      const cardId = makeSpatialDeliverableCardId(item.outputId);
      const placement = spatialLayout.cards.find((card) => card.tabId === cardId);
      if (placement) {
        map.set(item.outputId, placement);
      }
    }
    return map;
  }, [effectiveDeliverables, spatialLayout.cards]);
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

  const taskWindowPlacement = useMemo(
    () =>
      hasTaskWindow
        ? (spatialLayout.cards.find((card) => card.tabId === SPATIAL_TASK_WINDOW_CARD_ID) ?? null)
        : null,
    [hasTaskWindow, spatialLayout.cards],
  );
  const activeCamera = isNiriStripMode
    ? spatialLayout.fitCamera
    : (manualCamera ?? spatialLayout.fitCamera);
  const atFitAll =
    isNiriStripMode ||
    manualCamera === null ||
    isCameraAtFitAll(activeCamera, spatialLayout.fitCamera);
  const pendingManualCameraRef = useRef<SpatialCanvasCamera | null>(null);
  const cancelQueuedCameraFrameRef = useRef<(() => void) | null>(null);
  const invalidateGestureTrackBoundsRef = useRef<(() => void) | null>(null);
  const activeCameraRef = useRef<SpatialCanvasCamera>(activeCamera);
  activeCameraRef.current = isNiriStripMode
    ? spatialLayout.fitCamera
    : (pendingManualCameraRef.current ?? activeCamera);
  const spatialLayoutRef = useRef<SpatialCanvasLayout>(spatialLayout);
  spatialLayoutRef.current = spatialLayout;
  const effectiveStageSizeRef = useRef(effectiveStageSize);
  effectiveStageSizeRef.current = effectiveStageSize;

  const resetManualCamera = useCallback(() => {
    cancelQueuedCameraFrameRef.current?.();
    pendingManualCameraRef.current = null;
    activeCameraRef.current = spatialLayoutRef.current.fitCamera;
    setManualCamera(null);
  }, []);

  const focusStripCardById = useCallback(
    (cardId: string) => {
      resetManualCamera();
      if (cardId === SPATIAL_TASK_WINDOW_CARD_ID && hasTaskWindow) {
        setFocusedDeliverableId(null);
        setFocusedTaskWindow(true);
        onExitWaylandFocusToOverview?.();
        onFocus();
        setPreferredLayout('single');
        return;
      }
      const matchedWayland = waylandCards.find((w) => w.cardId === cardId);
      if (matchedWayland) {
        setFocusedTaskWindow(false);
        setFocusedDeliverableId(null);
        onFocus();
        onFocusWaylandCard?.(matchedWayland.key);
        setPreferredLayout('single');
        return;
      }
      const matchedDeliverable = effectiveDeliverables.find(
        (d) => makeSpatialDeliverableCardId(d.outputId) === cardId,
      );
      if (matchedDeliverable) {
        setFocusedTaskWindow(false);
        onExitWaylandFocusToOverview?.();
        onFocus();
        setFocusedDeliverableId(matchedDeliverable.outputId);
        if (spatialStageMode) {
          setPreferredLayout('single');
        }
        return;
      }
      const matchedTab = tabs.find((tab) => tab.id === cardId);
      if (matchedTab) {
        setFocusedTaskWindow(false);
        setFocusedDeliverableId(null);
        onExitWaylandFocusToOverview?.();
        onFocus();
        onSelectTab(matchedTab.id);
        setPreferredLayout('single');
      }
    },
    [
      effectiveDeliverables,
      hasTaskWindow,
      onExitWaylandFocusToOverview,
      onFocus,
      onFocusWaylandCard,
      onSelectTab,
      resetManualCamera,
      setPreferredLayout,
      spatialStageMode,
      tabs,
      waylandCards,
    ],
  );

  const stepStripFocus = useCallback(
    (delta: -1 | 1): boolean => {
      if (canvasCardIds.length < 2) return false;
      const curIdx = focusedStripCardId ? canvasCardIds.indexOf(focusedStripCardId) : -1;
      const baseIdx = curIdx >= 0 ? curIdx : 0;
      const nextIdx = Math.max(0, Math.min(canvasCardIds.length - 1, baseIdx + delta));
      if (nextIdx === baseIdx) return false;
      const targetId = canvasCardIds[nextIdx];
      if (!targetId) return false;
      focusStripCardById(targetId);
      return true;
    },
    [canvasCardIds, focusStripCardById, focusedStripCardId],
  );

  const resolveAdjacentRemainingCardId = useCallback(
    (closingCardId: string): string | null => {
      const idx = canvasCardIds.indexOf(closingCardId);
      const remaining = canvasCardIds.filter((id) => id !== closingCardId);
      if (remaining.length === 0) return null;
      if (idx <= 0) return remaining[0] ?? null;
      return remaining[Math.min(idx - 1, remaining.length - 1)] ?? null;
    },
    [canvasCardIds],
  );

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

  // Auto-focus the New Tab large search input when opening or returning to a fresh tab in 1:1 Focus mode,
  // and blur it when zooming out to 2D Overview so inactive overview thumbnails never keep a blue focus ring.
  useEffect(() => {
    if (effectiveLayout !== 'single' || isWaylandSpotlight) {
      if (
        typeof document !== 'undefined' &&
        newTabInputRef.current &&
        document.activeElement === newTabInputRef.current
      ) {
        newTabInputRef.current.blur();
      }
      return;
    }
    if (!showNewTabOverlay || !focused || editingUrl) return;
    const raf = requestAnimationFrame(() => {
      if (document.activeElement !== inputRef.current) {
        newTabInputRef.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [
    showNewTabOverlay,
    effectiveLayout,
    isWaylandSpotlight,
    focused,
    editingUrl,
    activeTab?.id,
  ]);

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

  // Measure stage track size so Niri Strip & Spatial Overview Canvas camera adapts seamlessly to window resizes
  useLayoutEffect(() => {
    const track = stageTrackRef.current;
    if (!track) return;
    const syncSize = () => {
      invalidateGestureTrackBoundsRef.current?.();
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
  }, [focusedDeliverable, isFullscreenStage, maximized, rect.height, rect.width, showInstallGuide]);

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
      resetManualCamera();
      const addedCount = tabs.length - prevCount;
      if (
        addedCount > 0 &&
        totalCanvasCards >= 2 &&
        resolvedPreferredLayout === 'single' &&
        (addedCount >= 2 || agentControlActive)
      ) {
        setFocusedDeliverableId(null);
        setPreferredLayout('overview');
      }
    }
  }, [agentControlActive, resolvedPreferredLayout, setPreferredLayout, tabs.length, totalCanvasCards]);

  // Automatically re-frame when Deliverable enters Output Spotlight (document arrives)
  const prevSpotlightRef = useRef(isSpotlightLayout);
  useEffect(() => {
    if (isSpotlightLayout && !prevSpotlightRef.current) {
      resetManualCamera();
    }
    prevSpotlightRef.current = isSpotlightLayout;
  }, [isSpotlightLayout]);

  // Auto-focus newly started Task Window on the 1:1 Niri Strip
  const lastFocusedTaskRunIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!spatialTaskWindow) {
      setFocusedTaskWindow(false);
      lastFocusedTaskRunIdRef.current = null;
      return;
    }
    if (
      spatialStageMode &&
      spatialTaskWindow.running &&
      spatialTaskWindow.runId !== lastFocusedTaskRunIdRef.current
    ) {
      lastFocusedTaskRunIdRef.current = spatialTaskWindow.runId;
      resetManualCamera();
      setFocusedDeliverableId(null);
      setFocusedTaskWindow(true);
      onExitWaylandFocusToOverview?.();
      setPreferredLayout('single');
    }
  }, [onExitWaylandFocusToOverview, setPreferredLayout, spatialStageMode, spatialTaskWindow]);

  // Automatically bring newly presented deliverables / reports smoothly into focus on Niri Strip
  useEffect(() => {
    if (effectiveDeliverables.length === 0) {
      knownDeliverableIdsRef.current = new Set();
      setFocusedDeliverableId(null);
      setLocalHoveredSourceUrl(null);
      return;
    }
    const prevKnown = knownDeliverableIdsRef.current;
    const nextIds = new Set(effectiveDeliverables.map((item) => item.outputId));
    let newestAddedId: string | null = null;
    for (const item of effectiveDeliverables) {
      if (!prevKnown.has(item.outputId)) {
        newestAddedId = item.outputId;
      }
    }
    knownDeliverableIdsRef.current = nextIds;

    if (focusedDeliverableId && !nextIds.has(focusedDeliverableId)) {
      setFocusedDeliverableId(null);
    }

    if (newestAddedId) {
      resetManualCamera();
      if (spatialStageMode) {
        setFocusedTaskWindow(false);
        onExitWaylandFocusToOverview?.();
        setFocusedDeliverableId(newestAddedId);
        setPreferredLayout('single');
      } else if (!focusedDeliverableId && resolvedPreferredLayout === 'single') {
        setPreferredLayout('overview');
      }
    }
  }, [
    effectiveDeliverables,
    focusedDeliverableId,
    onExitWaylandFocusToOverview,
    resolvedPreferredLayout,
    setPreferredLayout,
    spatialStageMode,
  ]);

  const hasBuildingSwitcherDeliverable = useMemo(
    () =>
      focusedDeliverable &&
      effectiveDeliverables.some((item) => item.synthesizing || item.streaming),
    [effectiveDeliverables, focusedDeliverable],
  );

  useEffect(() => {
    if (!hasBuildingSwitcherDeliverable || typeof window === 'undefined') return;
    setSwitcherClockMs(Date.now());
    const timer = window.setInterval(() => setSwitcherClockMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasBuildingSwitcherDeliverable]);

  // Non-passive wheel + macOS WKWebView GestureEvent (`gesturestart`/`gesturechange`/`gestureend`)
  // handler on Spatial Canvas:
  // - In 2D Overview: smooth cursor-focal trackpad pinch zoom & 2D pan
  // - In Niri Strip Focus (`isNiriStripMode`): pinch-out zooms out to 2D Overview, and horizontal
  //   trackpad swipe on margins/headers/peeking cards steps smoothly along the strip!
  useEffect(() => {
    if ((!isNiriStripMode && effectiveLayout !== 'overview') || showInstallGuide || focusedDeliverable) {
      return;
    }
    const track = stageTrackRef.current;
    if (!track) return;
    let wheelSettleTimer: number | null = null;
    let gestureBaseScale: number | null = null;
    let cachedTrackBounds: DOMRect | null = null;

    const clearCachedTrackBounds = () => {
      cachedTrackBounds = null;
    };
    invalidateGestureTrackBoundsRef.current = clearCachedTrackBounds;

    const cameraRaf = createRafCoalescer<SpatialCanvasCamera>((next) => {
      pendingManualCameraRef.current = null;
      setManualCamera(next);
    });
    const cancelQueuedCameraFrame = () => {
      cameraRaf.cancel();
      pendingManualCameraRef.current = null;
    };
    cancelQueuedCameraFrameRef.current = cancelQueuedCameraFrame;

    const scheduleManualCamera = (next: SpatialCanvasCamera) => {
      pendingManualCameraRef.current = next;
      activeCameraRef.current = next;
      cameraRaf.schedule(next);
    };

    const markActiveGesture = () => {
      setIsCanvasPanning(true);
      if (wheelSettleTimer !== null) {
        window.clearTimeout(wheelSettleTimer);
      }
      wheelSettleTimer = window.setTimeout(() => {
        wheelSettleTimer = null;
        clearCachedTrackBounds();
        setIsCanvasPanning(false);
      }, 140);
    };

    const resolveGestureFocal = (ev: { clientX?: number; clientY?: number }) => {
      const bounds = cachedTrackBounds ?? (cachedTrackBounds = track.getBoundingClientRect());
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
      if (isNiriStripMode) {
        if ((ev.ctrlKey || ev.metaKey) && ev.deltaY > 10 && totalCanvasCards >= 2) {
          ev.preventDefault();
          ev.stopPropagation();
          resetManualCamera();
          onExitWaylandFocusToOverview?.();
          setPreferredLayout('overview');
          return;
        }
        if (!ev.ctrlKey && !ev.metaKey && totalCanvasCards >= 2) {
          const target = ev.target instanceof Element ? ev.target : null;
          const overActiveInteractiveBody = Boolean(
            target?.closest('.hi0-browser-live-slot[data-strip-interactive="true"]'),
          );
          if (
            !overActiveInteractiveBody &&
            Math.abs(ev.deltaX) > Math.abs(ev.deltaY) * 1.25 &&
            Math.abs(ev.deltaX) >= 18
          ) {
            ev.preventDefault();
            ev.stopPropagation();
            const now = performance.now();
            if (now >= stripWheelCooldownUntilRef.current) {
              if (stepStripFocus(ev.deltaX > 0 ? 1 : -1)) {
                stripWheelCooldownUntilRef.current = now + 320;
              }
            }
          }
        }
        return;
      }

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
        scheduleManualCamera(zoomSpatialCameraAtPoint(curCam, focal, curCam.scale * zoomFactor));
        return;
      }
      scheduleManualCamera(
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
      if (isNiriStripMode) {
        if (totalCanvasCards >= 2) {
          rawEv.preventDefault();
        }
        return;
      }
      rawEv.preventDefault();
      rawEv.stopPropagation();
      gestureBaseScale = activeCameraRef.current.scale;
      setIsCanvasPanning(true);
    };

    const onGestureChange = (rawEv: Event) => {
      const ev = rawEv as WebKitGestureEventLike;
      const scaleFactor =
        typeof ev.scale === 'number' && Number.isFinite(ev.scale) && ev.scale > 0 ? ev.scale : 1;
      if (isNiriStripMode) {
        if (totalCanvasCards >= 2 && scaleFactor < 0.86) {
          rawEv.preventDefault();
          rawEv.stopPropagation();
          resetManualCamera();
          onExitWaylandFocusToOverview?.();
          setPreferredLayout('overview');
        }
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      const baseScale = gestureBaseScale ?? activeCameraRef.current.scale;
      const focal = resolveGestureFocal(ev);
      scheduleManualCamera(
        zoomSpatialCameraAtPoint(activeCameraRef.current, focal, baseScale * scaleFactor),
      );
    };

    const onGestureEnd = (rawEv: Event) => {
      if (isNiriStripMode) return;
      rawEv.preventDefault();
      rawEv.stopPropagation();
      cameraRaf.flush();
      clearCachedTrackBounds();
      gestureBaseScale = null;
      setIsCanvasPanning(false);
    };

    track.addEventListener('wheel', onWheel, { passive: false });
    track.addEventListener('gesturestart', onGestureStart, { passive: false });
    track.addEventListener('gesturechange', onGestureChange, { passive: false });
    track.addEventListener('gestureend', onGestureEnd, { passive: false });
    window.addEventListener('resize', clearCachedTrackBounds);
    return () => {
      cancelQueuedCameraFrame();
      clearCachedTrackBounds();
      if (cancelQueuedCameraFrameRef.current === cancelQueuedCameraFrame) {
        cancelQueuedCameraFrameRef.current = null;
      }
      if (invalidateGestureTrackBoundsRef.current === clearCachedTrackBounds) {
        invalidateGestureTrackBoundsRef.current = null;
      }
      if (wheelSettleTimer !== null) {
        window.clearTimeout(wheelSettleTimer);
      }
      track.removeEventListener('wheel', onWheel);
      track.removeEventListener('gesturestart', onGestureStart);
      track.removeEventListener('gesturechange', onGestureChange);
      track.removeEventListener('gestureend', onGestureEnd);
      window.removeEventListener('resize', clearCachedTrackBounds);
    };
  }, [
    effectiveLayout,
    focusedDeliverable,
    isNiriStripMode,
    onExitWaylandFocusToOverview,
    resetManualCamera,
    setPreferredLayout,
    showInstallGuide,
    stepStripFocus,
    totalCanvasCards,
  ]);

  // Close web context menu on Escape via capture-phase escape-stack and on window blur
  // (Radix DropdownMenu handles outside pointerdown and Arrow-key navigation)
  useEscapeLayer(Boolean(contextMenu), ESCAPE_LAYER_PRIORITY.BROWSER_CONTEXT_MENU, () => {
    onDismissContextMenu?.();
  });

  useEffect(() => {
    if (!contextMenu) return;
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      contextMenuPriorFocusRef.current = document.activeElement;
    }
    const raf =
      typeof window !== 'undefined'
        ? window.requestAnimationFrame(() => {
            const firstEnabled = contextMenuRef.current?.querySelector<HTMLElement>(
              '[role="menuitem"]:not([data-disabled])',
            );
            (firstEnabled ?? contextMenuRef.current)?.focus({ preventScroll: true });
          })
        : 0;
    const onBlur = () => onDismissContextMenu?.();
    window.addEventListener('blur', onBlur);
    return () => {
      if (typeof window !== 'undefined' && raf) {
        window.cancelAnimationFrame(raf);
      }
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

  // Niri Spatial Strip keyboard navigation (`Alt + ←/→` glides strip, `Alt + ↑/↓` toggles 2D Overview)
  useEffect(() => {
    if (!spatialStageMode || agentControlActive || showInstallGuide) return;
    const onStripNavKey = (ev: KeyboardEvent) => {
      if (ev.repeat || !ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
      if (document.querySelector('[role="dialog"], .hi0-launcher')) return;
      if (editingUrl) return;
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT')
      ) {
        return;
      }

      if (ev.code === 'ArrowLeft' || ev.code === 'ArrowRight') {
        if (totalCanvasCards < 2) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (effectiveLayout === 'overview') {
          if (focusedStripCardId) {
            focusStripCardById(focusedStripCardId);
          }
          return;
        }
        stepStripFocus(ev.code === 'ArrowLeft' ? -1 : 1);
      } else if (ev.code === 'ArrowUp' && effectiveLayout === 'single' && totalCanvasCards >= 2) {
        ev.preventDefault();
        ev.stopPropagation();
        resetManualCamera();
        onExitWaylandFocusToOverview?.();
        setPreferredLayout('overview');
      } else if (ev.code === 'ArrowDown' && effectiveLayout === 'overview') {
        ev.preventDefault();
        ev.stopPropagation();
        if (focusedStripCardId) {
          focusStripCardById(focusedStripCardId);
        } else {
          setPreferredLayout('single');
        }
      }
    };
    window.addEventListener('keydown', onStripNavKey, true);
    return () => window.removeEventListener('keydown', onStripNavKey, true);
  }, [
    agentControlActive,
    editingUrl,
    effectiveLayout,
    focusStripCardById,
    focusedStripCardId,
    onExitWaylandFocusToOverview,
    setPreferredLayout,
    showInstallGuide,
    spatialStageMode,
    stepStripFocus,
    totalCanvasCards,
  ]);
  // Escape stops active page loading when no local overlay/editor is open,
  // or returns from 1:1 Focus view back to the multi-window Spatial Overview Canvas (`Fit All`).
  useEscapeLayer(
    focused && !agentControlActive && !showInstallGuide && !isWaylandSpotlight && !editingUrl && !contextMenu,
    ESCAPE_LAYER_PRIORITY.BROWSER_WINDOW,
    () => {
      const activeEl =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (activeEl?.closest('.hi0-spirit-dock')) {
        return false;
      }
      if (
        activeEl?.closest('.hi0-spatial-deliverable') &&
        activeEl.matches('input, textarea, select, [role="combobox"], [role="listbox"]')
      ) {
        activeEl.blur();
        return true;
      }
      if (focusedDeliverable) {
        setFocusedDeliverableId(null);
        return true;
      }
      if (activeTab?.loading && effectiveLayout === 'single') {
        onHistory(activeTab.id, 'stop');
        return true;
      }
      if (totalCanvasCards >= 2 && effectiveLayout === 'single') {
        resetManualCamera();
        setPreferredLayout('overview');
        return true;
      }
      if (effectiveLayout === 'overview' && !atFitAll) {
        resetManualCamera();
        return true;
      }
      return false;
    },
  );

  // Desktop browser keyboard shortcuts — strictly gated on focused && !agentControlActive && !isWaylandSpotlight
  useEffect(() => {
    if (!focused || agentControlActive || showInstallGuide || isWaylandSpotlight) return;
    const onKey = (ev: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"], .hi0-launcher')) return;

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
    activeTab,
    tabs,
    onNewTab,
    onCloseTab,
    onReopenClosedTab,
    onSelectTab,
    onHistory,
    onDismissNavigationError,
    isFullscreenOverview,
    isWaylandSpotlight,
    setPreferredLayout,
    onFocus,
  ]);

  // Synchronously seed initial screen-space GPU `translate3d(...) scale(...)` on newly mounted 2nd+ cards
  // and on `.hi0-browser-live-slot` whenever `activeTab` changes, so cards & live browser viewports glide
  // smoothly along a straight linear trajectory with 0.0px separation and zero layout reflow.
  useLayoutEffect(() => {
    if (!isSpatialContinuousStage || focusedDeliverable) {
      prevFrameSnapshotRef.current = null;
      return;
    }
    const prev = prevFrameSnapshotRef.current;
    const worldEl = canvasWorldRef.current;
    if (prev && !isCanvasPanning && worldEl && totalCanvasCards >= 2) {
      for (const card of spatialLayout.cards) {
        if (prev.cardsById.has(card.tabId)) continue;
        const cardEl = Array.from(
          worldEl.querySelectorAll<HTMLElement>('[data-spatial-card-id]'),
        ).find((node) => node.dataset.spatialCardId === card.tabId);
        if (!cardEl) continue;
        const enterTransform = formatCardScreenTransform(card, prev.camera);
        const targetTransform = formatCardScreenTransform(card, activeCamera);
        if (enterTransform !== targetTransform) {
          cardEl.style.transition = 'none';
          cardEl.style.transform = enterTransform;
          void cardEl.offsetWidth;
          cardEl.style.transition = '';
          cardEl.style.transform = targetTransform;
        }
      }

      const slotEl = viewportRef.current;
      if (
        slotEl &&
        activeTab &&
        activeSpatialCard &&
        prev.activeTabId !== activeTab.id &&
        !(effectiveLayout === 'overview' && isActiveTabMaskedSerp)
      ) {
        const prevTabCard = prev.cardsById.get(activeTab.id);
        const enterTransform = prevTabCard
          ? formatBodyScreenTransform(prevTabCard, prev.camera)
          : formatBodyScreenTransform(activeSpatialCard, prev.camera);
        const targetTransform = formatBodyScreenTransform(activeSpatialCard, activeCamera);
        if (enterTransform !== targetTransform) {
          slotEl.style.transition = 'none';
          slotEl.style.transform = enterTransform;
          void slotEl.offsetWidth;
          slotEl.style.transition = '';
          slotEl.style.transform = targetTransform;
        }
      }
    }

    prevFrameSnapshotRef.current = {
      camera: activeCamera,
      cardsById: new Map(spatialLayout.cards.map((c) => [c.tabId, c])),
      activeTabId: activeTab?.id ?? null,
    };
  }, [
    activeCamera,
    activeSpatialCard,
    activeTab,
    effectiveLayout,
    focusedDeliverable,
    isActiveTabMaskedSerp,
    isCanvasPanning,
    isSpatialContinuousStage,
    spatialLayout.cards,
    totalCanvasCards,
    viewportRef,
  ]);

  // Synchronously project ALL live Wayland surfaces (`1:1` focused strip card, peeking strip neighbors,
  // and 2D Panorama Overview cards) via uniform GPU `translate3d` + `scale` in lockstep with `.hi0-browser-canvas-world`.
  const onWaylandProjectionChangeRef = useRef(onWaylandProjectionChange);
  onWaylandProjectionChangeRef.current = onWaylandProjectionChange;
  const computeWaylandProjectionRef = useRef<(() => void) | null>(null);
  const cachedProjectionOffsetRef = useRef<{
    offsetX: number;
    offsetY: number;
    hostParent: HTMLElement;
    trackEl: HTMLElement | null;
    geometryKey: string;
  } | null>(null);
  const hasWaylandProjectionObserver =
    Boolean(onWaylandProjectionChange) &&
    waylandCards.length > 0 &&
    !showInstallGuide &&
    !focusedDeliverable;
  const projectionGeometryKey = `${effectiveLayout}:${maximized ? 1 : 0}:${isFullscreenStage ? 1 : 0}:${rect.x}:${rect.y}:${rect.width}:${rect.height}`;

  useLayoutEffect(() => {
    const emit = onWaylandProjectionChangeRef.current;
    if (!emit) {
      computeWaylandProjectionRef.current = null;
      cachedProjectionOffsetRef.current = null;
      return;
    }
    if (waylandCards.length === 0 || showInstallGuide || focusedDeliverable) {
      computeWaylandProjectionRef.current = null;
      cachedProjectionOffsetRef.current = null;
      prevProjectedWaylandKeysRef.current = new Set();
      prevProjectedCameraRef.current = activeCamera;
      emit({ mode: 'hidden' });
      return;
    }

    const computeAndEmit = (forceMeasure = false) => {
      const cb = onWaylandProjectionChangeRef.current;
      if (!cb) return;
      const winEl = winRef.current;
      const hostParent = winEl?.parentElement ?? null;
      if (!winEl || !hostParent) return;
      const trackEl = stageTrackRef.current;
      const cached = cachedProjectionOffsetRef.current;
      let offsetX: number;
      let offsetY: number;
      if (
        !forceMeasure &&
        cached &&
        cached.hostParent === hostParent &&
        cached.trackEl === trackEl &&
        cached.geometryKey === projectionGeometryKey
      ) {
        offsetX = cached.offsetX;
        offsetY = cached.offsetY;
      } else {
        const hostRect = hostParent.getBoundingClientRect();
        const trackRect = trackEl ? trackEl.getBoundingClientRect() : hostRect;
        offsetX = trackRect.left - hostRect.left;
        offsetY = trackRect.top - hostRect.top;
        cachedProjectionOffsetRef.current = {
          offsetX,
          offsetY,
          hostParent,
          trackEl,
          geometryKey: projectionGeometryKey,
        };
      }

      const prevKeys = prevProjectedWaylandKeysRef.current;
      const prevCam = prevProjectedCameraRef.current;
      const nextKeys = new Set<string>();
      const placements = new Map<string, WaylandCardScreenPlacement>();

      for (const w of waylandCards) {
        const card = spatialLayout.cards.find((item) => item.tabId === w.cardId);
        if (!card) continue;
        nextKeys.add(w.key);
        const cardScale = card.cardScale ?? 1;
        const scale = activeCamera.scale * cardScale;
        const screenX = offsetX + activeCamera.translateX + card.x * activeCamera.scale;
        const screenY = offsetY + activeCamera.translateY + card.bodyY * activeCamera.scale;
        const interactive =
          effectiveLayout === 'single' &&
          !focusedDeliverable &&
          focusedWaylandCard?.key === w.key;
        const isNewlyMountedInMultiStrip =
          !prevKeys.has(w.key) &&
          prevCam !== null &&
          totalCanvasCards >= 2;
        placements.set(w.key, {
          screenX,
          screenY,
          screenWidth: Math.max(16, card.bodyWidth * scale),
          screenHeight: Math.max(16, card.bodyHeight * scale),
          bodyWidth: card.bodyWidth,
          bodyHeight: card.bodyHeight,
          scale,
          interactive,
          stripNeighbor: isNiriStripMode && !interactive,
          ...(isNewlyMountedInMultiStrip
            ? {
                enterFromScreenX: offsetX + prevCam.translateX + card.x * prevCam.scale,
                enterFromScreenY: offsetY + prevCam.translateY + card.bodyY * prevCam.scale,
              }
            : {}),
        });
      }

      prevProjectedWaylandKeysRef.current = nextKeys;
      prevProjectedCameraRef.current = activeCamera;
      cb({
        mode: 'canvas',
        focusedKey:
          effectiveLayout === 'single' && focusedWaylandCard ? focusedWaylandCard.key : null,
        panning: isCanvasPanning,
        placements,
      });
    };

    computeWaylandProjectionRef.current = () => computeAndEmit(true);
    computeAndEmit(false);
  }, [
    activeCamera,
    effectiveLayout,
    focusedDeliverable,
    focusedWaylandCard,
    isCanvasPanning,
    isFullscreenStage,
    maximized,
    projectionGeometryKey,
    rect.height,
    rect.width,
    rect.x,
    rect.y,
    showInstallGuide,
    spatialLayout.cards,
    totalCanvasCards,
    waylandCards,
  ]);

  useEffect(() => {
    if (!hasWaylandProjectionObserver || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      cachedProjectionOffsetRef.current = null;
      computeWaylandProjectionRef.current?.();
    });
    const winEl = winRef.current;
    const hostParent = winEl?.parentElement ?? null;
    if (hostParent) ro.observe(hostParent);
    if (winEl) ro.observe(winEl);
    if (stageTrackRef.current) ro.observe(stageTrackRef.current);
    return () => ro.disconnect();
  }, [hasWaylandProjectionObserver]);

  const handleCanvasPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    const target = ev.target as HTMLElement | null;
    if (isNiriStripMode) {
      if (
        ev.button !== 0 ||
        totalCanvasCards < 2 ||
        target?.closest('.hi0-browser-spatial-card, .hi0-browser-live-slot')
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      onFocus();
      activePointerCleanupRef.current?.();
      const startX = ev.clientX;
      const startY = ev.clientY;
      let moved = false;
      const onMove = (mv: PointerEvent) => {
        if (Math.hypot(mv.clientX - startX, mv.clientY - startY) >= 6) {
          moved = true;
        }
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', cleanup);
        if (activePointerCleanupRef.current === cleanup) {
          activePointerCleanupRef.current = null;
        }
      };
      const onUp = () => {
        const didMove = moved;
        cleanup();
        if (!didMove) {
          resetManualCamera();
          onExitWaylandFocusToOverview?.();
          setPreferredLayout('overview');
        }
      };
      activePointerCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', cleanup);
      return;
    }

    if (effectiveLayout !== 'overview') return;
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
    cancelQueuedCameraFrameRef.current?.();
    const originCam = activeCameraRef.current;
    let moved = false;

    const rafBatch = createRafCoalescer<{ clientX: number; clientY: number }>(({ clientX, clientY }) => {
      const dx = clientX - startX;
      const dy = clientY - startY;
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
    });

    const onMove = (mv: PointerEvent) => {
      const dx = mv.clientX - startX;
      const dy = mv.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      if (!moved) {
        moved = true;
        setIsCanvasPanning(true);
      }
      rafBatch.schedule({ clientX: mv.clientX, clientY: mv.clientY });
    };

    const cleanup = () => {
      rafBatch.cancel();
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
      if (didMove) {
        rafBatch.flush();
      }
      cleanup();
      if (!didMove && isBackgroundDrag) {
        resetManualCamera();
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
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    const rafBatch = createRafCoalescer<{ clientX: number; clientY: number }>(({ clientX, clientY }) => {
      const nextX = Math.max(16, Math.min(viewportWidth - 120, origX + (clientX - startX)));
      const nextY = Math.max(48, Math.min(viewportHeight - 120, origY + (clientY - startY)));
      onRectChange({ ...rect, x: nextX, y: nextY });
    });

    const onMove = (mv: PointerEvent) => {
      rafBatch.schedule({ clientX: mv.clientX, clientY: mv.clientY });
    };
    const cleanup = () => {
      rafBatch.cancel();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cleanup);
      if (activePointerCleanupRef.current === cleanup) {
        activePointerCleanupRef.current = null;
      }
    };
    const onUp = () => {
      rafBatch.flush();
      cleanup();
    };
    activePointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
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
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    const rafBatch = createRafCoalescer<{ clientX: number; clientY: number }>(({ clientX, clientY }) => {
      const dx = clientX - startX;
      const dy = clientY - startY;
      let { x, y, width, height } = orig;
      if (edges.includes('e')) {
        width = Math.max(320, Math.min(viewportWidth - x - 8, orig.width + dx));
      }
      if (edges.includes('w')) {
        const nextW = Math.max(320, orig.width - dx);
        x = orig.x + (orig.width - nextW);
        width = nextW;
      }
      if (edges.includes('s')) {
        height = Math.max(300, Math.min(viewportHeight - y - 96, orig.height + dy));
      }
      onRectChange({ x, y, width, height });
    });

    const onMove = (mv: PointerEvent) => {
      rafBatch.schedule({ clientX: mv.clientX, clientY: mv.clientY });
    };
    const cleanup = () => {
      rafBatch.cancel();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cleanup);
      if (activePointerCleanupRef.current === cleanup) {
        activePointerCleanupRef.current = null;
      }
    };
    const onUp = () => {
      rafBatch.flush();
      cleanup();
    };
    activePointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cleanup);
  };

  const handleSubmitUrl = (ev: React.SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const trimmed = draftUrl.trim();
    setEditingUrl(false);
    if (!trimmed || !activeTab) return;
    onDismissNavigationError?.();
    onNavigate(activeTab.id, trimmed);
  };

  const handleSubmitNewTabSearch = (ev: React.SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const trimmed = newTabQuery.trim();
    if (!trimmed || !activeTab) return;
    onDismissNavigationError?.();
    onNavigate(activeTab.id, trimmed);
  };

  const boxStyle: React.CSSProperties = isFullscreenStage
    ? {
        left: 0,
        top: 0,
        width: '100vw',
        height: '100vh',
        zIndex,
      }
    : maximized && !spatialStageMode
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

  const windowActionsDisabled = agentControlActive || awaitingHuman;
  const windowMenuBtnRef = useRef<HTMLButtonElement>(null);

  const openWindowActionMenu = (anchor: { x: number; y: number }, triggerEl: HTMLElement | null) => {
    if (windowActionsDisabled || !onOpenContextMenu) return;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const snapBrowser = (side: SnapSide) => {
      onFocus();
      if (maximized) {
        onToggleMaximize();
      }
      const snap = computeSnapRect(side, viewport);
      const topShift = Math.min(34, Math.max(0, snap.y - 60));
      onRectChange({
        x: snap.x,
        y: snap.y - topShift,
        width: snap.width,
        height: snap.height + topShift,
      });
    };
    const nudgeBrowser = (dx: number, dy: number) => {
      if (maximized) return;
      onFocus();
      onRectChange(
        computeNudgedWindowRect(rect, dx, dy, viewport, {
          minTop: 60,
          minWidth: 320,
          minHeight: 300,
          bottomInset: 120,
        }),
      );
    };
    const resizeBrowser = (dw: number, dh: number) => {
      if (maximized) return;
      onFocus();
      onRectChange(
        computeResizedWindowRect(rect, dw, dh, viewport, {
          minTop: 60,
          minWidth: 320,
          minHeight: 300,
          bottomInset: 96,
          sideInset: 8,
        }),
      );
    };

    onOpenContextMenu({
      x: anchor.x,
      y: anchor.y,
      triggerEl,
      ariaLabel: t('stage.window.actionsMenuAria'),
      items: buildWindowActionMenuItems({
        maximized,
        t: (key) => t(key as Parameters<typeof t>[0]),
        onSnap: snapBrowser,
        onNudge: nudgeBrowser,
        onResize: resizeBrowser,
        onToggleMaximize,
        onMinimize,
        onClose: onCloseAll,
      }),
    });
  };

  return (
    <div
      ref={winRef}
      className="hi0-browser-win"
      data-focused={String(focused)}
      data-maximized={String(maximized)}
      data-canvas-fullscreen={isFullscreenStage ? 'true' : undefined}
      data-wayland-spotlight={isWaylandSpotlight ? 'true' : undefined}
      data-spatial-stage={spatialStageMode ? 'true' : undefined}
      style={boxStyle}
      onPointerDownCapture={(ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.closest('button, input, form, [role="tab"], [role="menu"]')) {
          return;
        }
        onFocus();
      }}
    >
      {/* Legacy floating-window single-row bar (omitted on Unified Spatial Stage where every card on the Niri Strip owns its own integrated header) */}
      {!isFullscreenStage ? (
        <div
          className="hi0-browser-navbar"
          onPointerDown={spatialStageMode ? undefined : startDrag}
          onDoubleClick={(ev) => {
            if ((ev.target as HTMLElement).closest('button, input, form')) return;
            onToggleMaximize();
          }}
          onKeyDown={(ev) => {
            if (windowActionsDisabled || !onOpenContextMenu) return;
            if (!((ev.shiftKey && ev.key === 'F10') || ev.key === 'ContextMenu')) return;
            const target = ev.target as HTMLElement | null;
            if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
            ev.preventDefault();
            ev.stopPropagation();
            const anchorEl = target ?? windowMenuBtnRef.current ?? ev.currentTarget;
            const bounds = anchorEl.getBoundingClientRect();
            openWindowActionMenu(
              { x: Math.round(bounds.left), y: Math.round(bounds.bottom + 4) },
              target ?? windowMenuBtnRef.current,
            );
          }}
        >
          {showInstallGuide ? (
            <div className="hi0-browser-nav-group">
              <span className="hi0-browser-brand" aria-hidden="true">
                <AppIcon
                  app={{ id: 'chromium', title: t('catalog.app.browser'), kind: 'builtin', installed: true }}
                  size={16}
                />
              </span>
              <span className="hi0-browser-guide-bar-title">{t('catalog.app.browser')}</span>
            </div>
          ) : isWaylandSpotlight && focusedWaylandCard ? (
            <div className="hi0-browser-nav-group">
              {totalCanvasCards >= 2 ? (
                <ChromeButton
                  type="button"
                  className="hi0-browser-overview-return"
                  data-layout-mode="overview"
                  title={t('browser.layout.overviewHint')}
                  aria-label={t('browser.layout.overview')}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    resetManualCamera();
                    onExitWaylandFocusToOverview?.();
                    setPreferredLayout('overview');
                  }}
                >
                  <LayoutGrid size={13} strokeWidth={1.95} aria-hidden="true" />
                  <span className="hi0-browser-overview-return__label">
                    {t('browser.layout.overview')}
                  </span>
                  <span className="hi0-browser-overview-return__count" aria-hidden="true">
                    {totalCanvasCards}
                  </span>
                </ChromeButton>
              ) : null}

              <span className="hi0-browser-brand" aria-hidden="true">
                <AppIcon
                  app={
                    focusedWaylandCard.app ?? {
                      id: focusedWaylandCard.appId,
                      title: focusedWaylandCard.title,
                      kind: 'desktop',
                      installed: true,
                    }
                  }
                  size={16}
                />
              </span>
              <span className="hi0-browser-guide-bar-title">{focusedWaylandCard.title}</span>
            </div>
          ) : (
            <div className="hi0-browser-nav-group">
              {totalCanvasCards >= 2 ? (
                <ChromeButton
                  type="button"
                  className="hi0-browser-overview-return"
                  data-layout-mode="overview"
                  title={t('browser.layout.overviewHint')}
                  aria-label={t('browser.layout.overview')}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    resetManualCamera();
                    setPreferredLayout('overview');
                  }}
                >
                  <LayoutGrid size={13} strokeWidth={1.95} aria-hidden="true" />
                  <span className="hi0-browser-overview-return__label">
                    {t('browser.layout.overview')}
                  </span>
                  <span className="hi0-browser-overview-return__count" aria-hidden="true">
                    {totalCanvasCards}
                  </span>
                </ChromeButton>
              ) : null}

              <ChromeButton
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
              </ChromeButton>

              <ChromeButton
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
              </ChromeButton>

              <ChromeButton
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
              </ChromeButton>
            </div>
          )}

          {!showInstallGuide && !isWaylandSpotlight ? (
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
                <ChromeButton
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
                    {display.kind === 'new-tab' ? (
                      <OmnibarLeadIcon kind={display.kind} />
                    ) : (
                      <TabFavicon url={activeTab?.url ?? ''} loading={isLoading} size={13} />
                    )}
                  </span>
                  <span className="hi0-browser-url-host">
                    {display.kind === 'new-tab' ? t('browser.urlPlaceholder') : display.host}
                  </span>
                  {display.path ? <span className="hi0-browser-url-path">{display.path}</span> : null}
                </ChromeButton>
              )}
            </div>
          ) : (
            <div />
          )}

          <div className="hi0-browser-window-actions">
            {!showInstallGuide && !isWaylandSpotlight ? (
              <ChromeButton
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
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
              </ChromeButton>
            ) : null}

            <div className="hi0-win-controls">
              {onOpenContextMenu ? (
                <ChromeButton
                  ref={windowMenuBtnRef}
                  className="hi0-win-ghost hi0-win-ghost--menu"
                  aria-label={t('stage.window.actionsMenuAria')}
                  aria-haspopup="menu"
                  title={t('stage.window.actionsMenuAria')}
                  disabled={windowActionsDisabled}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    const bounds = ev.currentTarget.getBoundingClientRect();
                    openWindowActionMenu(
                      { x: Math.round(bounds.left), y: Math.round(bounds.bottom + 4) },
                      ev.currentTarget,
                    );
                  }}
                >
                  <MoreHorizontal size={13} strokeWidth={2} aria-hidden="true" />
                </ChromeButton>
              ) : null}
              {!spatialStageMode ? (
                <ChromeButton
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
                </ChromeButton>
              ) : null}
              <ChromeButton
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
              </ChromeButton>
              <ChromeButton
                type="button"
                className="hi0-win-ghost hi0-win-ghost--close"
                aria-label={
                  isWaylandSpotlight && focusedWaylandCard
                    ? t('common.close')
                    : activeTab && totalCanvasCards >= 2
                      ? t('browser.closeTabAria', {
                          title: activeTab.title || display.host || t('browser.newTab'),
                        })
                      : t('common.close')
                }
                title={
                  isWaylandSpotlight && focusedWaylandCard
                    ? t('common.close')
                    : activeTab && totalCanvasCards >= 2
                      ? t('browser.closeTabAria', {
                          title: activeTab.title || display.host || t('browser.newTab'),
                        })
                      : t('common.close')
                }
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => {
                  ev.stopPropagation();
                  if (isWaylandSpotlight && focusedWaylandCard) {
                    onCloseWaylandCard?.(focusedWaylandCard.key);
                    if (totalCanvasCards >= 2) {
                      resetManualCamera();
                      setPreferredLayout('overview');
                    }
                    return;
                  }
                  if (activeTab && totalCanvasCards >= 2) {
                    onCloseTab(activeTab.id);
                    resetManualCamera();
                    setPreferredLayout('overview');
                    return;
                  }
                  onCloseAll();
                }}
              >
                <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
                  <path d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                </svg>
              </ChromeButton>
            </div>
          </div>

          {!showInstallGuide ? (
            <div
              className="hi0-browser-progress"
              data-loading={String(isLoading)}
              aria-hidden="true"
            >
              <div className="hi0-browser-progress__bar" />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Native-feeling Web Right-Click Context Menu */}
      {contextMenu && !showInstallGuide ? (() => {
        const browserContextMenuContent = (
          <DropdownMenu.Content
            ref={contextMenuRef}
            forceMount
            className="hi0-browser-menu hi0-browser-menu--context arc-ui"
            aria-label={t('browser.context.aria')}
            side="bottom"
            align="start"
            collisionPadding={10}
            style={{ zIndex: 5300 }}
            onCloseAutoFocus={(ev) => {
              ev.preventDefault();
              contextMenuPriorFocusRef.current?.focus?.({ preventScroll: true });
            }}
            onContextMenu={(ev) => ev.preventDefault()}
            onPointerDown={(ev) => ev.stopPropagation()}
          >
            {contextMenu.linkUrl ? (
              <>
                <DropdownMenu.Item
                  className="hi0-browser-menu__item"
                  onSelect={() => {
                    const link = contextMenu.linkUrl!;
                    onDismissContextMenu?.();
                    onNewTab(link);
                  }}
                >
                  <ExternalLink size={13.5} strokeWidth={1.85} aria-hidden="true" />
                  <span className="hi0-browser-menu__item-label">
                    {t('browser.context.openLinkNewTab')}
                  </span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="hi0-browser-menu__item"
                  onSelect={() => {
                    const link = contextMenu.linkUrl!;
                    onDismissContextMenu?.();
                    void copyTextToClipboard(link).then((ok) => {
                      if (!ok) {
                        notifyWarning(t('feedback.copyFailedTitle'), t('feedback.copyFailedBody'));
                      }
                    });
                  }}
                >
                  <Link2 size={13.5} strokeWidth={1.85} aria-hidden="true" />
                  <span className="hi0-browser-menu__item-label">
                    {t('browser.context.copyLink')}
                  </span>
                </DropdownMenu.Item>
              </>
            ) : null}

            {contextMenu.selectionText ? (
              <DropdownMenu.Item
                className="hi0-browser-menu__item"
                onSelect={() => {
                  const text = contextMenu.selectionText!;
                  onDismissContextMenu?.();
                  void copyTextToClipboard(text).then((ok) => {
                    if (!ok) {
                      notifyWarning(t('feedback.copyFailedTitle'), t('feedback.copyFailedBody'));
                    }
                  });
                }}
              >
                <Copy size={13.5} strokeWidth={1.85} aria-hidden="true" />
                <span className="hi0-browser-menu__item-label">
                  {t('browser.context.copyText')}
                </span>
              </DropdownMenu.Item>
            ) : null}

            {contextMenu.linkUrl || contextMenu.selectionText ? (
              <DropdownMenu.Separator className="hi0-browser-menu__divider" />
            ) : null}

            <DropdownMenu.Item
              className="hi0-browser-menu__item"
              disabled={!activeTab?.canGoBack}
              onSelect={() => {
                onDismissContextMenu?.();
                if (activeTab) onHistory(activeTab.id, 'back');
              }}
            >
              <ChevronLeft size={13.5} strokeWidth={1.85} aria-hidden="true" />
              <span className="hi0-browser-menu__item-label">{t('browser.back')}</span>
            </DropdownMenu.Item>

            <DropdownMenu.Item
              className="hi0-browser-menu__item"
              disabled={!activeTab?.canGoForward}
              onSelect={() => {
                onDismissContextMenu?.();
                if (activeTab) onHistory(activeTab.id, 'forward');
              }}
            >
              <ChevronRight size={13.5} strokeWidth={1.85} aria-hidden="true" />
              <span className="hi0-browser-menu__item-label">{t('browser.forward')}</span>
            </DropdownMenu.Item>

            <DropdownMenu.Item
              className="hi0-browser-menu__item"
              disabled={!activeTab}
              onSelect={() => {
                onDismissContextMenu?.();
                if (activeTab) onHistory(activeTab.id, 'reload');
              }}
            >
              <RotateCw size={13} strokeWidth={1.85} aria-hidden="true" />
              <span className="hi0-browser-menu__item-label">{t('common.refresh')}</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        );
        const contextMenuTree = (
          <DropdownMenu.Root
            open
            modal={false}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) onDismissContextMenu?.();
            }}
          >
            <DropdownMenu.Trigger asChild>
              <span
                tabIndex={-1}
                style={{
                  position: 'fixed',
                  left: `${contextMenu.clientX}px`,
                  top: `${contextMenu.clientY}px`,
                  width: 0,
                  height: 0,
                  pointerEvents: 'none',
                }}
              />
            </DropdownMenu.Trigger>
            {typeof document === 'undefined' ? (
              browserContextMenuContent
            ) : (
              <DropdownMenu.Portal>{browserContextMenuContent}</DropdownMenu.Portal>
            )}
          </DropdownMenu.Root>
        );
        return typeof document !== 'undefined'
          ? createPortal(contextMenuTree, document.body)
          : contextMenuTree;
      })() : null}

      {/* Inline Omnibar Error Feedback (outer bar in legacy floating window mode) */}
      {navigationError && !isSpatialContinuousStage ? (
        <div className="hi0-browser-nav-error" role="alert">
          <AlertCircle size={13.5} className="hi0-browser-nav-error__icon" aria-hidden="true" />
          <span className="hi0-browser-nav-error__text">{navigationError}</span>
          {onDismissNavigationError ? (
            <ChromeButton
              type="button"
              className="hi0-browser-nav-error__close"
              aria-label={t('common.close')}
              onClick={onDismissNavigationError}
            >
              <X size={12} aria-hidden="true" />
            </ChromeButton>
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
                  <ChromeButton
                    key={opt.id}
                    type="button"
                    className="hi0-browser-guide__btn"
                    onClick={() => openExternal(opt.url)}
                  >
                    <span>{opt.label}</span>
                    <ExternalLink size={12.5} aria-hidden="true" />
                  </ChromeButton>
                ))}
              </div>
              {onRetryAvailability ? (
                <ChromeButton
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
                </ChromeButton>
              ) : null}
            </div>
          </div>
        ) : focusedDeliverableItem && !isSpatialContinuousStage ? (
          <div className="hi0-spatial-deliverable-focus-stage">
            <SpatialDeliverableCard
              deliverable={focusedDeliverableItem}
              mode="focused"
              liveTabUrls={liveTabUrls}
              onToggleFocus={() => {
                onFocus();
                setFocusedDeliverableId(null);
              }}
              onDismiss={() => {
                const dismissedId = focusedDeliverableItem.outputId;
                const remaining = effectiveDeliverables.filter((d) => d.outputId !== dismissedId);
                setFocusedDeliverableId(remaining.length > 0 ? (remaining[remaining.length - 1]?.outputId ?? null) : null);
                onDismissSpatialDeliverable?.(dismissedId);
              }}
              onHoverSourceUrl={setLocalHoveredSourceUrl}
              onOpenSourceUrl={(url) => {
                const matchedId = matchBrowserTabBySourceUrl(tabs, url, {
                  allowHostFallback: false,
                });
                if (matchedId) {
                  setFocusedDeliverableId(null);
                  onSelectTab(matchedId);
                  setPreferredLayout('single');
                  return;
                }
                if (onOpenDeliverableSourceUrl) {
                  setFocusedDeliverableId(null);
                  onOpenDeliverableSourceUrl(url);
                  return;
                }
                onNewTab(url);
              }}
            />

            {effectiveDeliverables.length > 1 || tabs.length > 0 ? (
              <nav
                className="hi0-spatial-switcher-dock"
                aria-label={t('managed.deliverable.switcherAria')}
              >
                <ChromeButton
                  type="button"
                  className="hi0-spatial-switcher-pill hi0-spatial-switcher-pill--canvas"
                  onClick={() => {
                    onFocus();
                    setFocusedDeliverableId(null);
                  }}
                >
                  <LayoutGrid size={12.5} strokeWidth={2} aria-hidden="true" />
                  <span>{t('managed.deliverable.canvasShort')}</span>
                </ChromeButton>

                {effectiveDeliverables.map((item) => {
                  const isCurrent = item.outputId === focusedDeliverableItem.outputId;
                  const isBuilding = item.synthesizing || item.streaming;
                  const label =
                    item.document?.title || item.title || t('managed.deliverable.cardBadge');
                  const sec = Math.max(0, Math.floor((switcherClockMs - item.startedAt) / 1000));
                  const mins = Math.floor(sec / 60);
                  const rem = String(sec % 60).padStart(2, '0');
                  return (
                    <ChromeButton
                      key={item.outputId}
                      type="button"
                      className="hi0-spatial-switcher-pill"
                      data-active={isCurrent ? 'true' : undefined}
                      data-building={isBuilding ? 'true' : undefined}
                      title={label}
                      onClick={() => {
                        onFocus();
                        setFocusedDeliverableId(item.outputId);
                      }}
                    >
                      {isBuilding ? (
                        <span className="hi0-spatial-switcher-dot" aria-hidden="true" />
                      ) : item.kind === 'html' ? (
                        <Layers size={12} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <FileText size={12} strokeWidth={2} aria-hidden="true" />
                      )}
                      <span className="hi0-spatial-switcher-label">{label}</span>
                      {isBuilding ? (
                        <span className="hi0-spatial-switcher-time tabular-nums">
                          {mins}:{rem}
                        </span>
                      ) : null}
                    </ChromeButton>
                  );
                })}
              </nav>
            ) : null}
          </div>
        ) : (
          <>
            <div
              ref={stageTrackRef}
              className="hi0-browser-stage-track"
              data-layout={effectiveLayout}
              data-spatial-stage={isSpatialContinuousStage ? 'true' : undefined}
              data-panning={isCanvasPanning ? 'true' : undefined}
              onPointerDown={handleCanvasPointerDown}
            >
              <div
                ref={canvasWorldRef}
                className="hi0-browser-canvas-world"
                data-layout={effectiveLayout}
                data-spatial-stage={isSpatialContinuousStage ? 'true' : undefined}
                data-panning={isCanvasPanning ? 'true' : undefined}
                style={
                  !isSpatialContinuousStage && effectiveLayout === 'overview'
                    ? {
                        width: `${spatialLayout.worldWidth}px`,
                        height: `${spatialLayout.worldHeight}px`,
                        transform: `translate3d(${activeCamera.translateX}px, ${activeCamera.translateY}px, 0) scale(${activeCamera.scale})`,
                      }
                    : undefined
                }
              >
                {isSpatialContinuousStage || effectiveLayout === 'overview'
                  ? tabs.map((tab, idx) => {
                      const card = spatialLayout.cards.find((item) => item.tabId === tab.id);
                      if (!card) return null;
                      const isActive = tab.id === activeTab?.id;
                      const isFocusedOnStrip =
                        isNiriStripMode && !isWaylandSpotlight && !focusedDeliverable && isActive;
                      const isStripNeighbor = isNiriStripMode && !isFocusedOnStrip;
                      const isHighlighted = tab.id === highlightedTabId;
                      const isAiActive = aiActiveTabIds.has(tab.id);
                      const isReceded = card.spotlightRole === 'reference';
                      const isRecededHovered = isReceded && hoveredRecededTabId === tab.id;
                      const cardScale = card.cardScale ?? 1;
                      const maskedSerpQuery =
                        effectiveLayout === 'overview' ? extractAutomatedSerpQuery(tab.url) : null;
                      const isMaskedSerp = Boolean(maskedSerpQuery);
                      const tabDisplay = splitDisplayUrl(tab.url);
                      const tabIsNew = tabDisplay.kind === 'new-tab';
                      const hostLabel = maskedSerpQuery
                        ? maskedSerpQuery
                        : tabIsNew
                          ? t('browser.newTab')
                          : tabDisplay.host;
                      const tabLabel = maskedSerpQuery
                        ? maskedSerpQuery
                        : tabIsNew
                          ? t('browser.newTab')
                          : tab.title || tabDisplay.host || t('browser.newTab');
                      const headerScale = isNiriStripMode
                        ? 1
                        : Math.max(0.24, spatialLayout.headerCounterScale * cardScale);
                      const rigidHeaderInnerBoost =
                        isSpatialContinuousStage && effectiveLayout === 'overview'
                          ? Math.min(
                              card.headerHeight / 28,
                              Math.max(1, 1 / Math.max(0.24, activeCamera.scale * cardScale)),
                            )
                          : 1;
                      return (
                        <article
                          key={tab.id}
                          className="hi0-browser-spatial-card"
                          data-spatial-card-id={tab.id}
                          data-active={String(isFocusedOnStrip || (effectiveLayout === 'overview' && isActive))}
                          data-strip-focused={isFocusedOnStrip ? 'true' : undefined}
                          data-strip-neighbor={isStripNeighbor ? 'true' : undefined}
                          data-single-enter={
                            isNiriStripMode && totalCanvasCards === 1 ? 'true' : undefined
                          }
                          data-ai-active={isAiActive ? 'true' : undefined}
                          data-spotlight-receded={isReceded ? 'true' : undefined}
                          data-spotlight-hovered={isRecededHovered ? 'true' : undefined}
                          data-source-highlighted={isHighlighted ? 'true' : undefined}
                          data-tab-id={tab.id}
                          data-col-index={idx}
                          style={
                            isSpatialContinuousStage
                              ? {
                                  left: '0px',
                                  top: '0px',
                                  width: `${card.width}px`,
                                  height: `${card.height}px`,
                                  transformOrigin: '0 0',
                                  transform: formatCardScreenTransform(card, activeCamera),
                                }
                              : {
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
                                }
                          }
                          onPointerEnter={isReceded ? () => setHoveredRecededTabId(tab.id) : undefined}
                          onPointerLeave={
                            isReceded
                              ? () => setHoveredRecededTabId((prev) => (prev === tab.id ? null : prev))
                              : undefined
                          }
                        >
                          {isFocusedOnStrip ? (
                            <div
                              className="hi0-browser-navbar hi0-browser-navbar--card"
                              onDoubleClick={(ev) => {
                                if ((ev.target as HTMLElement).closest('button, input, form')) {
                                  return;
                                }
                                onToggleMaximize();
                              }}
                            >
                              <div className="hi0-browser-nav-group">
                                <ChromeButton
                                  type="button"
                                  className="hi0-browser-nav-btn"
                                  disabled={!tab.canGoBack}
                                  title={t('browser.back')}
                                  aria-label={t('browser.back')}
                                  onPointerDown={(ev) => ev.stopPropagation()}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    onHistory(tab.id, 'back');
                                  }}
                                >
                                  <ChevronLeft size={15} strokeWidth={1.85} />
                                </ChromeButton>

                                <ChromeButton
                                  type="button"
                                  className="hi0-browser-nav-btn"
                                  disabled={!tab.canGoForward}
                                  title={t('browser.forward')}
                                  aria-label={t('browser.forward')}
                                  onPointerDown={(ev) => ev.stopPropagation()}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    onHistory(tab.id, 'forward');
                                  }}
                                >
                                  <ChevronRight size={15} strokeWidth={1.85} />
                                </ChromeButton>

                                <ChromeButton
                                  type="button"
                                  className="hi0-browser-nav-btn"
                                  disabled={!activeTab}
                                  title={isLoading ? t('browser.stopLoading') : t('common.refresh')}
                                  aria-label={
                                    isLoading ? t('browser.stopLoading') : t('common.refresh')
                                  }
                                  onPointerDown={(ev) => ev.stopPropagation()}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    onHistory(tab.id, isLoading ? 'stop' : 'reload');
                                  }}
                                >
                                  {isLoading ? (
                                    <X size={13.5} strokeWidth={2} />
                                  ) : (
                                    <RotateCw size={13} strokeWidth={1.9} />
                                  )}
                                </ChromeButton>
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
                                  <ChromeButton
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
                                      {display.kind === 'new-tab' ? (
                                        <OmnibarLeadIcon kind={display.kind} />
                                      ) : (
                                        <TabFavicon
                                          url={tab.url ?? ''}
                                          loading={isLoading}
                                          size={13}
                                        />
                                      )}
                                    </span>
                                    <span className="hi0-browser-url-host">
                                      {display.kind === 'new-tab'
                                        ? t('browser.urlPlaceholder')
                                        : display.host}
                                    </span>
                                    {display.path ? (
                                      <span className="hi0-browser-url-path">{display.path}</span>
                                    ) : null}
                                  </ChromeButton>
                                )}
                              </div>

                              <div className="hi0-browser-window-actions">
                                <ChromeButton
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
                                  <Plus size={14} strokeWidth={2} aria-hidden="true" />
                                </ChromeButton>

                                <div className="hi0-win-controls">
                                  <ChromeButton
                                    type="button"
                                    className="hi0-win-ghost hi0-win-ghost--maximize"
                                    aria-label={
                                      maximized
                                        ? t('stage.window.restore')
                                        : t('stage.window.maximize')
                                    }
                                    title={
                                      maximized
                                        ? t('stage.window.restore')
                                        : t('stage.window.maximize')
                                    }
                                    onPointerDown={(ev) => ev.stopPropagation()}
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      onToggleMaximize();
                                    }}
                                  >
                                    {maximized ? (
                                      <svg
                                        viewBox="0 0 14 14"
                                        width="12"
                                        height="12"
                                        fill="none"
                                        aria-hidden="true"
                                      >
                                        <path
                                          d="M4.6 4.25V3.1c0-.72.58-1.3 1.3-1.3h4.55c.72 0 1.3.58 1.3 1.3v4.55c0 .72-.58 1.3-1.3 1.3H9.25"
                                          stroke="currentColor"
                                          strokeWidth="1.3"
                                          strokeLinecap="round"
                                          strokeLinejoin="round"
                                        />
                                        <rect
                                          x="2"
                                          y="4.25"
                                          width="7.25"
                                          height="7.25"
                                          rx="1.45"
                                          stroke="currentColor"
                                          strokeWidth="1.3"
                                        />
                                      </svg>
                                    ) : (
                                      <svg
                                        viewBox="0 0 14 14"
                                        width="12"
                                        height="12"
                                        fill="none"
                                        aria-hidden="true"
                                      >
                                        <rect
                                          x="2.25"
                                          y="2.25"
                                          width="9.5"
                                          height="9.5"
                                          rx="1.75"
                                          stroke="currentColor"
                                          strokeWidth="1.35"
                                        />
                                      </svg>
                                    )}
                                  </ChromeButton>
                                  <ChromeButton
                                    type="button"
                                    className="hi0-win-ghost hi0-win-ghost--close"
                                    aria-label={
                                      totalCanvasCards >= 2
                                        ? t('browser.closeTabAria', { title: tabLabel })
                                        : t('common.close')
                                    }
                                    title={
                                      totalCanvasCards >= 2
                                        ? t('browser.closeTabAria', { title: tabLabel })
                                        : t('common.close')
                                    }
                                    onPointerDown={(ev) => ev.stopPropagation()}
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      const nextNeighborId = resolveAdjacentRemainingCardId(tab.id);
                                      if (tabs.length >= 2) {
                                        onCloseTab(tab.id);
                                      } else {
                                        onCloseAll();
                                      }
                                      if (nextNeighborId) {
                                        focusStripCardById(nextNeighborId);
                                      }
                                    }}
                                  >
                                    <svg
                                      viewBox="0 0 14 14"
                                      width="12"
                                      height="12"
                                      fill="none"
                                      aria-hidden="true"
                                    >
                                      <path
                                        d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5"
                                        stroke="currentColor"
                                        strokeWidth="1.35"
                                        strokeLinecap="round"
                                      />
                                    </svg>
                                  </ChromeButton>
                                </div>
                              </div>

                              <div
                                className="hi0-browser-progress"
                                data-loading={String(isLoading)}
                                aria-hidden="true"
                              >
                                <div className="hi0-browser-progress__bar" />
                              </div>
                            </div>
                          ) : (
                            <div
                              className="hi0-browser-spatial-card__head-slot"
                              style={{ height: `${card.headerHeight}px` }}
                            >
                              <header
                                className="hi0-browser-spatial-card__head"
                                style={
                                  isSpatialContinuousStage
                                    ? {
                                        width: `${(card.width / rigidHeaderInnerBoost).toFixed(2)}px`,
                                        height: `${(card.headerHeight / rigidHeaderInnerBoost).toFixed(2)}px`,
                                        transform: `scale(${rigidHeaderInnerBoost.toFixed(4)})`,
                                      }
                                    : {
                                        width: `${Math.round(card.width * headerScale)}px`,
                                        height: `${SPATIAL_WINDOW_BASE_HEADER_HEIGHT}px`,
                                        transform: `scale(${(1 / headerScale).toFixed(4)})`,
                                      }
                                }
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  focusStripCardById(tab.id);
                                }}
                              >
                                {!isNiriStripMode ? (
                                  <span className="hi0-browser-niri-col__index" aria-hidden="true">
                                    {card.index + 1}
                                  </span>
                                ) : null}
                                {isMaskedSerp ? (
                                  <span className="hi0-browser-tab-icon" aria-hidden="true">
                                    {tab.loading ? (
                                      <span className="hi0-browser-tab-spinner" />
                                    ) : (
                                      <Search size={13} strokeWidth={1.9} />
                                    )}
                                  </span>
                                ) : (
                                  <TabFavicon
                                    url={tab.url}
                                    loading={Boolean(tab.loading)}
                                    size={13}
                                  />
                                )}
                                <span className="hi0-browser-niri-col__host">{hostLabel}</span>
                                {!isMaskedSerp &&
                                !tabIsNew &&
                                tab.title &&
                                tab.title !== hostLabel ? (
                                  <span className="hi0-browser-niri-col__title">{tab.title}</span>
                                ) : null}
                                <span className="hi0-browser-niri-col__spacer" />
                                {!isNiriStripMode ? (
                                  <span
                                    className="hi0-browser-spatial-card__zoom"
                                    aria-hidden="true"
                                  >
                                    <Maximize2 size={11.5} strokeWidth={1.9} />
                                  </span>
                                ) : null}
                                <ChromeButton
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
                                </ChromeButton>
                              </header>
                            </div>
                          )}

                          <div
                            className="hi0-browser-spatial-card__body"
                            style={{
                              width: `${card.bodyWidth}px`,
                              height: `${card.bodyHeight}px`,
                            }}
                          >
                            {!isActive || isMaskedSerp ? (
                              <ChromeButton
                                type="button"
                                className="hi0-browser-niri-col__activate"
                                aria-label={t('browser.layout.activateHint', { title: tabLabel })}
                                title={t('browser.layout.activateHint', { title: tabLabel })}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  focusStripCardById(tab.id);
                                }}
                              >
                                <NiriColumnPreview
                                  tab={tab}
                                  tabLabel={tabLabel}
                                  hostLabel={hostLabel}
                                  isNewTabUrl={tabIsNew}
                                  maskedSerpQuery={maskedSerpQuery}
                                />
                              </ChromeButton>
                            ) : null}
                          </div>
                        </article>
                      );
                    })
                  : null}

                {isSpatialContinuousStage || effectiveLayout === 'overview'
                  ? waylandCards.map((w) => {
                      const card = spatialLayout.cards.find((item) => item.tabId === w.cardId);
                      if (!card) return null;
                      const isFocusedOnStrip =
                        isNiriStripMode && isWaylandSpotlight && focusedWaylandCard?.key === w.key;
                      const isStripNeighbor = isNiriStripMode && !isFocusedOnStrip;
                      const cardScale = card.cardScale ?? 1;
                      const headerScale = isNiriStripMode
                        ? 1
                        : Math.max(0.24, spatialLayout.headerCounterScale * cardScale);
                      const rigidHeaderInnerBoost =
                        isSpatialContinuousStage && effectiveLayout === 'overview'
                          ? Math.min(
                              card.headerHeight / 28,
                              Math.max(1, 1 / Math.max(0.24, activeCamera.scale * cardScale)),
                            )
                          : 1;
                      return (
                        <article
                          key={w.cardId}
                          className="hi0-browser-spatial-card hi0-wayland-spatial-card"
                          data-spatial-card-id={w.cardId}
                          data-active={String(isFocusedOnStrip)}
                          data-strip-focused={isFocusedOnStrip ? 'true' : undefined}
                          data-strip-neighbor={isStripNeighbor ? 'true' : undefined}
                          data-single-enter={
                            isNiriStripMode && totalCanvasCards === 1 ? 'true' : undefined
                          }
                          data-wayland-key={w.key}
                          style={
                            isSpatialContinuousStage
                              ? {
                                  left: '0px',
                                  top: '0px',
                                  width: `${card.width}px`,
                                  height: `${card.height}px`,
                                  transformOrigin: '0 0',
                                  transform: formatCardScreenTransform(card, activeCamera),
                                }
                              : {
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
                                }
                          }
                        >
                          {isFocusedOnStrip ? (
                            <div
                              className="hi0-browser-navbar hi0-browser-navbar--card"
                              onDoubleClick={(ev) => {
                                if ((ev.target as HTMLElement).closest('button, input, form')) {
                                  return;
                                }
                                onToggleMaximize();
                              }}
                            >
                              <div className="hi0-browser-nav-group">
                                <span className="hi0-browser-brand" aria-hidden="true">
                                  <AppIcon
                                    app={
                                      w.app ?? {
                                        id: w.appId,
                                        title: w.title,
                                        kind: 'desktop',
                                        installed: true,
                                      }
                                    }
                                    size={16}
                                  />
                                </span>
                                <span className="hi0-browser-guide-bar-title">{w.title}</span>
                              </div>

                              <div />

                              <div className="hi0-browser-window-actions">
                                <div className="hi0-win-controls">
                                  <ChromeButton
                                    type="button"
                                    className="hi0-win-ghost hi0-win-ghost--maximize"
                                    aria-label={
                                      maximized
                                        ? t('stage.window.restore')
                                        : t('stage.window.maximize')
                                    }
                                    title={
                                      maximized
                                        ? t('stage.window.restore')
                                        : t('stage.window.maximize')
                                    }
                                    onPointerDown={(ev) => ev.stopPropagation()}
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      onToggleMaximize();
                                    }}
                                  >
                                    {maximized ? (
                                      <svg
                                        viewBox="0 0 14 14"
                                        width="12"
                                        height="12"
                                        fill="none"
                                        aria-hidden="true"
                                      >
                                        <path
                                          d="M4.6 4.25V3.1c0-.72.58-1.3 1.3-1.3h4.55c.72 0 1.3.58 1.3 1.3v4.55c0 .72-.58 1.3-1.3 1.3H9.25"
                                          stroke="currentColor"
                                          strokeWidth="1.3"
                                          strokeLinecap="round"
                                          strokeLinejoin="round"
                                        />
                                        <rect
                                          x="2"
                                          y="4.25"
                                          width="7.25"
                                          height="7.25"
                                          rx="1.45"
                                          stroke="currentColor"
                                          strokeWidth="1.3"
                                        />
                                      </svg>
                                    ) : (
                                      <svg
                                        viewBox="0 0 14 14"
                                        width="12"
                                        height="12"
                                        fill="none"
                                        aria-hidden="true"
                                      >
                                        <rect
                                          x="2.25"
                                          y="2.25"
                                          width="9.5"
                                          height="9.5"
                                          rx="1.75"
                                          stroke="currentColor"
                                          strokeWidth="1.35"
                                        />
                                      </svg>
                                    )}
                                  </ChromeButton>
                                  <ChromeButton
                                    type="button"
                                    className="hi0-win-ghost hi0-win-ghost--close"
                                    aria-label={t('common.close')}
                                    title={t('common.close')}
                                    onPointerDown={(ev) => ev.stopPropagation()}
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      const nextNeighborId = resolveAdjacentRemainingCardId(
                                        w.cardId,
                                      );
                                      onCloseWaylandCard?.(w.key);
                                      if (nextNeighborId) {
                                        focusStripCardById(nextNeighborId);
                                      }
                                    }}
                                  >
                                    <svg
                                      viewBox="0 0 14 14"
                                      width="12"
                                      height="12"
                                      fill="none"
                                      aria-hidden="true"
                                    >
                                      <path
                                        d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5"
                                        stroke="currentColor"
                                        strokeWidth="1.35"
                                        strokeLinecap="round"
                                      />
                                    </svg>
                                  </ChromeButton>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div
                              className="hi0-browser-spatial-card__head-slot"
                              style={{ height: `${card.headerHeight}px` }}
                            >
                              <header
                                className="hi0-browser-spatial-card__head"
                                style={
                                  isSpatialContinuousStage
                                    ? {
                                        width: `${(card.width / rigidHeaderInnerBoost).toFixed(2)}px`,
                                        height: `${(card.headerHeight / rigidHeaderInnerBoost).toFixed(2)}px`,
                                        transform: `scale(${rigidHeaderInnerBoost.toFixed(4)})`,
                                      }
                                    : {
                                        width: `${Math.round(card.width * headerScale)}px`,
                                        height: `${SPATIAL_WINDOW_BASE_HEADER_HEIGHT}px`,
                                        transform: `scale(${(1 / headerScale).toFixed(4)})`,
                                      }
                                }
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  focusStripCardById(w.cardId);
                                }}
                              >
                                {!isNiriStripMode ? (
                                  <span className="hi0-browser-niri-col__index" aria-hidden="true">
                                    {card.index + 1}
                                  </span>
                                ) : null}
                                <span className="hi0-browser-tab-icon" aria-hidden="true">
                                  <AppIcon
                                    app={
                                      w.app ?? {
                                        id: w.appId,
                                        title: w.title,
                                        kind: 'desktop',
                                        installed: true,
                                      }
                                    }
                                    size={13}
                                  />
                                </span>
                                <span className="hi0-browser-niri-col__host">{w.title}</span>
                                <span className="hi0-browser-niri-col__spacer" />
                                {!isNiriStripMode ? (
                                  <span
                                    className="hi0-browser-spatial-card__zoom"
                                    aria-hidden="true"
                                  >
                                    <Maximize2 size={11.5} strokeWidth={1.9} />
                                  </span>
                                ) : null}
                                <ChromeButton
                                  type="button"
                                  className="hi0-browser-niri-col__close"
                                  aria-label={t('common.close')}
                                  title={t('common.close')}
                                  onPointerDown={(ev) => ev.stopPropagation()}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    onCloseWaylandCard?.(w.key);
                                  }}
                                >
                                  <X size={12} strokeWidth={2} />
                                </ChromeButton>
                              </header>
                            </div>
                          )}

                          <div
                            className="hi0-browser-spatial-card__body"
                            style={{
                              width: `${card.bodyWidth}px`,
                              height: `${card.bodyHeight}px`,
                            }}
                          >
                            {!isFocusedOnStrip ? (
                              <ChromeButton
                                type="button"
                                className="hi0-wayland-spatial-card__activate"
                                aria-label={t('browser.layout.activateHint', { title: w.title })}
                                title={t('browser.layout.activateHint', { title: w.title })}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  focusStripCardById(w.cardId);
                                }}
                              />
                            ) : null}
                          </div>
                        </article>
                      );
                    })
                  : null}

                {isSpatialContinuousStage && spatialTaskWindow && taskWindowPlacement ? (
                  <Suspense
                    fallback={
                      <div
                        style={{
                          position: 'absolute',
                          left: 0,
                          top: 0,
                          width: `${taskWindowPlacement.width}px`,
                          height: `${taskWindowPlacement.height}px`,
                          transformOrigin: '0 0',
                          transform: formatCardScreenTransform(taskWindowPlacement, activeCamera),
                          borderRadius: 'var(--radius-lg)',
                          overflow: 'hidden',
                          pointerEvents: 'none',
                        }}
                      >
                        <ModalSuspenseFallback variant="inline" />
                      </div>
                    }
                  >
                    <LazySpatialTaskWindowCard
                      task={spatialTaskWindow}
                      placement={taskWindowPlacement}
                      screenTransform={formatCardScreenTransform(taskWindowPlacement, activeCamera)}
                      stripFocused={
                        isNiriStripMode && focusedStripCardId === SPATIAL_TASK_WINDOW_CARD_ID
                      }
                      stripExpandedWide={maximized}
                      onFocusCard={() => focusStripCardById(SPATIAL_TASK_WINDOW_CARD_ID)}
                      onToggleWide={onToggleMaximize}
                    />
                  </Suspense>
                ) : null}

                {isSpatialContinuousStage || effectiveLayout === 'overview'
                  ? effectiveDeliverables.map((item) => {
                      const cardPlacement = deliverableCardsByOutputId.get(item.outputId);
                      if (!cardPlacement) return null;
                      const cardId = makeSpatialDeliverableCardId(item.outputId);
                      const isStripFocusedCard =
                        isNiriStripMode && focusedStripCardId === cardId;
                      return (
                        <SpatialDeliverableCard
                          key={item.outputId}
                          deliverable={item}
                          mode="tile"
                          stripWindowed={isSpatialContinuousStage}
                          stripFocused={isStripFocusedCard}
                          stripExpandedWide={maximized}
                          onToggleWide={isSpatialContinuousStage ? onToggleMaximize : undefined}
                          placement={cardPlacement}
                          screenTransform={
                            isSpatialContinuousStage
                              ? formatCardScreenTransform(cardPlacement, activeCamera)
                              : null
                          }
                          headerCounterScale={
                            isNiriStripMode ? 1 : spatialLayout.headerCounterScale
                          }
                          liveTabUrls={liveTabUrls}
                          onToggleFocus={() => {
                            if (isSpatialContinuousStage) {
                              focusStripCardById(cardId);
                            } else {
                              onFocus();
                              setFocusedDeliverableId(item.outputId);
                            }
                          }}
                          onDismiss={() => {
                            const nextId = isSpatialContinuousStage
                              ? resolveAdjacentRemainingCardId(cardId)
                              : null;
                            onDismissSpatialDeliverable?.(item.outputId);
                            if (nextId) {
                              focusStripCardById(nextId);
                            }
                          }}
                          onHoverSourceUrl={setLocalHoveredSourceUrl}
                          onOpenSourceUrl={(url) => {
                            const matchedId = matchBrowserTabBySourceUrl(tabs, url, {
                              allowHostFallback: false,
                            });
                            if (matchedId) {
                              setFocusedDeliverableId(null);
                              setFocusedTaskWindow(false);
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
                      );
                    })
                  : null}

                <div
                  ref={viewportRef}
                  className="hi0-browser-live-slot"
                  data-layout={effectiveLayout}
                  data-spatial-stage={isSpatialContinuousStage ? 'true' : undefined}
                  data-strip-interactive={
                    isNiriStripMode &&
                    !isWaylandSpotlight &&
                    !focusedDeliverable &&
                    !(focusedTaskWindow && hasTaskWindow) &&
                    Boolean(activeTab)
                      ? 'true'
                      : undefined
                  }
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
                    isSpatialContinuousStage
                      ? activeSpatialCard !== null &&
                          !(effectiveLayout === 'overview' && isActiveTabMaskedSerp)
                      : (!isWaylandSpotlight && effectiveLayout === 'single' && Boolean(activeTab)) ||
                          (effectiveLayout === 'overview' &&
                            activeSpatialCard !== null &&
                            !isActiveTabMaskedSerp),
                  )}
                  style={
                    isSpatialContinuousStage
                      ? activeSpatialCard &&
                        !(effectiveLayout === 'overview' && isActiveTabMaskedSerp)
                        ? {
                            left: '0px',
                            top: '0px',
                            width: `${activeSpatialCard.bodyWidth}px`,
                            height: `${activeSpatialCard.bodyHeight}px`,
                            transformOrigin: '0 0',
                            transform: formatBodyScreenTransform(activeSpatialCard, activeCamera),
                          }
                        : { display: 'none' }
                      : isWaylandSpotlight
                        ? { display: 'none' }
                        : effectiveLayout === 'overview' && activeSpatialCard && !isActiveTabMaskedSerp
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
                  {isSpatialContinuousStage &&
                  isNiriStripMode &&
                  !isWaylandSpotlight &&
                  navigationError ? (
                    <div className="hi0-browser-nav-error hi0-browser-nav-error--card" role="alert">
                      <AlertCircle
                        size={13.5}
                        className="hi0-browser-nav-error__icon"
                        aria-hidden="true"
                      />
                      <span className="hi0-browser-nav-error__text">{navigationError}</span>
                      {onDismissNavigationError ? (
                        <ChromeButton
                          type="button"
                          className="hi0-browser-nav-error__close"
                          aria-label={t('common.close')}
                          onClick={onDismissNavigationError}
                        >
                          <X size={12} aria-hidden="true" />
                        </ChromeButton>
                      ) : null}
                    </div>
                  ) : null}

                  {viewportSlot}

                  {(effectiveLayout === 'overview' || (isNiriStripMode && isWaylandSpotlight)) &&
                  activeTab &&
                  !isActiveTabMaskedSerp ? (
                    <ChromeButton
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
                        focusStripCardById(activeTab.id);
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
                      <ChromeButton
                        type="submit"
                        className="hi0-browser-newtab__submit"
                        data-ready={String(newTabQuery.trim().length > 0)}
                        aria-label={t('browser.go')}
                        title={t('browser.go')}
                      >
                        <ArrowRight size={15} strokeWidth={2.1} aria-hidden="true" />
                      </ChromeButton>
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
                <ChromeButton
                  type="button"
                  className="hi0-browser-download-toast__close"
                  aria-label={t('common.close')}
                  onClick={() => setVisibleDownload(null)}
                >
                  <X size={12} strokeWidth={2} />
                </ChromeButton>
              </div>
            ) : null}
          </>
        )}
      </div>

      {!maximized && !isFullscreenOverview && !spatialStageMode && (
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
