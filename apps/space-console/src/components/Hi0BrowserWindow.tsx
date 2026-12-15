import { useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  ExternalLink,
  Folder,
  Globe,
  Link2,
  Lock,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { AppIcon } from '../AppIcon';
import { t, useI18n } from '../i18n';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import type {
  HostBrowserDownloadNotice,
  HostBrowserUnavailableReason,
} from './HostBrowserViewport';
import './hi0-browser.css';

export interface BrowserTabItem {
  id: string;
  appId: string;
  targetId?: string | null;
  title: string;
  url: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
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

export interface BrowserFindResult {
  ok: boolean;
  total: number;
  current: number;
}

export type BrowserHistoryAction = 'back' | 'forward' | 'reload' | 'stop';

export interface Hi0BrowserWindowProps {
  tabs: BrowserTabItem[];
  activeTabId: string | null;
  rect: BrowserRect;
  maximized: boolean;
  pinned: boolean;
  focused: boolean;
  agentControlActive?: boolean;
  zIndex: number;
  zoom?: number;
  lastDownload?: HostBrowserDownloadNotice | null;
  canClearSession?: boolean;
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
  onOpenCapsule: (anchor: DOMRect) => void;
  onSelectTab: (tabId: string) => void;
  onNewTab: (url?: string) => void;
  onCloseTab: (tabId: string) => void;
  onReopenClosedTab?: () => void;
  onNavigate: (tabId: string, url: string) => void;
  onHistory: (tabId: string, action: BrowserHistoryAction) => void;
  onZoomChange?: (nextZoom: number) => void;
  onFindInPage?: (
    tabId: string,
    query: string,
    options?: { backwards?: boolean; clear?: boolean },
  ) => Promise<BrowserFindResult>;
  onClearBrowserData?: () => Promise<{ ok: boolean; error?: string }>;
}

const DEDICATED_PREVIEW_PATH_RE = /^\/preview\/[^/]+\/(.+)$/;
const LEGACY_SPACE_PREVIEW_PATH_RE = /^\/api\/space-preview\/[^/]+\/(.+)$/;
const NEW_TAB_PATH_RE = /^\/new-tab\/?$/;
const DEV_PORT_PROXY_HOST_RE = /^(\d+)\.hi0\.localhost$/i;

const HOST_BROWSER_INSTALL_OPTIONS = [
  { id: 'chrome', label: 'Google Chrome', url: 'https://www.google.com/chrome/' },
  { id: 'edge', label: 'Microsoft Edge', url: 'https://www.microsoft.com/edge' },
  { id: 'brave', label: 'Brave', url: 'https://brave.com/download/' },
] as const;

export const BROWSER_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

export function stepBrowserZoom(current: number, direction: 'in' | 'out' | 'reset'): number {
  if (direction === 'reset') return 1;
  const normalized = Number.isFinite(current) && current > 0 ? current : 1;
  if (direction === 'in') {
    for (const step of BROWSER_ZOOM_STEPS) {
      if (step > normalized + 0.005) return step;
    }
    return BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1];
  }
  for (let i = BROWSER_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (BROWSER_ZOOM_STEPS[i] < normalized - 0.005) return BROWSER_ZOOM_STEPS[i];
  }
  return BROWSER_ZOOM_STEPS[0];
}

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

export function isExternalOpenableUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || isNewTabBrowserUrl(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname.endsWith('.hi0.localhost')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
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

export function Hi0BrowserWindow({
  tabs,
  activeTabId,
  rect,
  maximized,
  pinned,
  focused,
  agentControlActive = false,
  zIndex,
  zoom = 1,
  lastDownload = null,
  canClearSession = false,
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
  onOpenCapsule,
  onSelectTab,
  onNewTab,
  onCloseTab,
  onReopenClosedTab,
  onNavigate,
  onHistory,
  onZoomChange,
  onFindInPage,
  onClearBrowserData,
}: Hi0BrowserWindowProps) {
  const { t } = useI18n();
  const winRef = useRef<HTMLDivElement>(null);
  const newTabInputId = useId();
  const findInputId = useId();

  const [editingUrl, setEditingUrl] = useState(false);
  const [draftUrl, setDraftUrl] = useState('');
  const [newTabQuery, setNewTabQuery] = useState('');
  const [rechecking, setRechecking] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [overflowOpen, setOverflowOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearingSession, setClearingSession] = useState(false);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatches, setFindMatches] = useState<{ total: number; current: number }>({
    total: 0,
    current: 0,
  });

  // Track only downloads that complete after this window mounted
  const initialDownloadIdRef = useRef<string | null>(lastDownload?.id ?? null);
  const [visibleDownload, setVisibleDownload] = useState<HostBrowserDownloadNotice | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const newTabInputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const overflowBtnRef = useRef<HTMLButtonElement>(null);
  const overflowMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const tabstripRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const copiedTimerRef = useRef<number | null>(null);

  const activeTab = tabs.find((item) => item.id === activeTabId) ?? tabs[0] ?? null;
  const display = splitDisplayUrl(activeTab?.url ?? '');
  const showInstallGuide = Boolean(unavailableReason) && tabs.length === 0;
  const isNewTab = !showInstallGuide && Boolean(activeTab) && isNewTabBrowserUrl(activeTab?.url);
  const showNewTabOverlay = isNewTab && !agentControlActive;
  const canCopyCurrentUrl = Boolean(display.editable);
  const canOpenExternal = isExternalOpenableUrl(activeTab?.url);
  const zoomPercent = Math.round((Number.isFinite(zoom) && zoom > 0 ? zoom : 1) * 100);
  const isLoading = Boolean(activeTab?.loading);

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
    setOverflowOpen(false);
    setConfirmClear(false);
    setFindOpen(false);
    setFindQuery('');
    setFindMatches({ total: 0, current: 0 });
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

  // Focus Find-in-Page input when opened
  useEffect(() => {
    if (!findOpen) return;
    const raf = requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [findOpen]);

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

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  // Keep active tab scrolled cleanly into view inside horizontal strip
  useEffect(() => {
    const strip = tabstripRef.current;
    if (!strip || !activeTab) return;
    const activeEl = strip.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeTab?.id, tabs.length]);

  // Close overflow menu on outside pointerdown or Escape
  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (
        overflowMenuRef.current?.contains(target) ||
        overflowBtnRef.current?.contains(target)
      ) {
        return;
      }
      setOverflowOpen(false);
      setConfirmClear(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        setOverflowOpen(false);
        setConfirmClear(false);
        overflowBtnRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [overflowOpen]);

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

  const closeFindBar = () => {
    setFindOpen(false);
    setFindMatches({ total: 0, current: 0 });
    if (activeTab && onFindInPage) {
      void onFindInPage(activeTab.id, '', { clear: true });
    }
  };

  const runFind = (query: string, backwards = false) => {
    if (!activeTab || !onFindInPage) return;
    if (!query) {
      setFindMatches({ total: 0, current: 0 });
      void onFindInPage(activeTab.id, '', { clear: true });
      return;
    }
    void onFindInPage(activeTab.id, query, { backwards }).then((res) => {
      if (res.ok) {
        setFindMatches({ total: res.total, current: res.current });
      }
    });
  };

  // Desktop browser keyboard shortcuts — strictly gated on focused && !agentControlActive
  useEffect(() => {
    if (!focused || agentControlActive || showInstallGuide) return;
    const onKey = (ev: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"], .hi0-launcher')) return;

      // Escape stops active page loading when no local overlay/editor is open
      if (
        ev.key === 'Escape' &&
        !editingUrl &&
        !overflowOpen &&
        !contextMenu &&
        !findOpen &&
        activeTab?.loading
      ) {
        ev.preventDefault();
        ev.stopPropagation();
        onHistory(activeTab.id, 'stop');
        return;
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
        ev.preventDefault();
        ev.stopPropagation();
        onDismissNavigationError?.();
        setEditingUrl(true);
      } else if (k === 't' && ev.shiftKey && onReopenClosedTab) {
        ev.preventDefault();
        ev.stopPropagation();
        onReopenClosedTab();
      } else if (k === 't') {
        ev.preventDefault();
        ev.stopPropagation();
        onNewTab();
      } else if (k === 'w' && activeTab) {
        ev.preventDefault();
        ev.stopPropagation();
        onCloseTab(activeTab.id);
      } else if (k === 'r' && activeTab) {
        ev.preventDefault();
        ev.stopPropagation();
        onHistory(activeTab.id, 'reload');
      } else if (k === 'f' && activeTab && !isNewTab && onFindInPage) {
        ev.preventDefault();
        ev.stopPropagation();
        setOverflowOpen(false);
        setFindOpen(true);
      } else if ((k === '=' || k === '+') && onZoomChange) {
        ev.preventDefault();
        ev.stopPropagation();
        onZoomChange(stepBrowserZoom(zoom, 'in'));
      } else if (k === '-' && onZoomChange) {
        ev.preventDefault();
        ev.stopPropagation();
        onZoomChange(stepBrowserZoom(zoom, 'out'));
      } else if (k === '0' && onZoomChange) {
        ev.preventDefault();
        ev.stopPropagation();
        onZoomChange(1);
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
    overflowOpen,
    contextMenu,
    findOpen,
    isNewTab,
    activeTab,
    tabs,
    zoom,
    onNewTab,
    onCloseTab,
    onReopenClosedTab,
    onSelectTab,
    onHistory,
    onFindInPage,
    onZoomChange,
    onDismissNavigationError,
  ]);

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

  const handleCopyCurrentUrl = async () => {
    if (!display.editable) return;
    const ok = await copyTextToClipboard(display.editable);
    if (!ok) return;
    setCopiedUrl(true);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedUrl(false);
    }, 1500);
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

  const effectiveZIndex = pinned ? 3200 + (zIndex % 600) : zIndex;
  const boxStyle: React.CSSProperties = maximized
    ? {
        left: 12,
        top: 60,
        width: 'calc(100vw - 24px)',
        height: 'calc(100vh - 156px)',
        zIndex: effectiveZIndex,
      }
    : {
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
        zIndex: effectiveZIndex,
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
    const menuW = 208;
    const menuH = 220;
    const left = Math.max(8, Math.min(relX, Math.max(8, maxW - menuW - 8)));
    const top = Math.max(44, Math.min(relY, Math.max(44, maxH - menuH - 8)));
    return { left, top };
  })();

  const isMac =
    typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  const modKey = isMac ? '⌘' : 'Ctrl+';

  return (
    <div
      ref={winRef}
      className="hi0-browser-win"
      data-focused={String(focused)}
      data-maximized={String(maximized)}
      data-pinned={String(pinned)}
      style={boxStyle}
      onPointerDownCapture={(ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.closest('button, input, form, [role="tab"], [role="menu"]')) {
          return;
        }
        onFocus();
      }}
    >
      {/* Row 1: Unified seamless horizontal tab strip + window controls */}
      <div
        className="hi0-browser-tabbar"
        onPointerDown={startDrag}
        onDoubleClick={(ev) => {
          if ((ev.target as HTMLElement).closest('button, input, form, [role="tab"]')) return;
          onToggleMaximize();
        }}
      >
        <button
          type="button"
          className="hi0-browser-brand-btn"
          aria-label={t('stage.capsule.aria')}
          title={t('stage.capsule.aria')}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => {
            ev.stopPropagation();
            const btn = ev.currentTarget as HTMLButtonElement;
            onOpenCapsule(btn.getBoundingClientRect());
            btn.blur();
          }}
        >
          <AppIcon
            app={{ id: 'chromium', title: 'Chromium', kind: 'builtin', installed: true }}
            size={16}
          />
        </button>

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

      {/* Row 2: Unified navigation + centered pill omnibar + compact right actions */}
      {!showInstallGuide ? (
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

          <div className="hi0-browser-actions-group">
            {zoomPercent !== 100 && onZoomChange ? (
              <button
                type="button"
                className="hi0-browser-zoom-pill"
                title={t('browser.zoom.reset')}
                aria-label={t('browser.zoom.reset')}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onZoomChange(1);
                }}
              >
                {zoomPercent}%
              </button>
            ) : null}

            <button
              type="button"
              className="hi0-browser-action-btn"
              data-copied={String(copiedUrl)}
              disabled={!canCopyCurrentUrl}
              title={copiedUrl ? t('browser.copiedUrl') : t('browser.copyUrl')}
              aria-label={copiedUrl ? t('browser.copiedUrl') : t('browser.copyUrl')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                void handleCopyCurrentUrl();
              }}
            >
              {copiedUrl ? (
                <Check size={13.5} strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <Copy size={13} strokeWidth={1.85} aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              className="hi0-browser-action-btn"
              disabled={!canOpenExternal}
              title={t('browser.openInHost')}
              aria-label={t('browser.openInHost')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                if (activeTab?.url && canOpenExternal) {
                  openExternal(activeTab.url);
                }
              }}
            >
              <ExternalLink size={13} strokeWidth={1.85} aria-hidden="true" />
            </button>

            <button
              ref={overflowBtnRef}
              type="button"
              className="hi0-browser-action-btn"
              data-active={String(overflowOpen)}
              aria-haspopup="menu"
              aria-expanded={overflowOpen}
              aria-label={t('browser.moreActions')}
              title={t('browser.moreActions')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                setOverflowOpen((prev) => {
                  if (prev) setConfirmClear(false);
                  return !prev;
                });
              }}
            >
              <MoreHorizontal size={14.5} strokeWidth={1.9} aria-hidden="true" />
            </button>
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

      {/* Compact Overflow Menu (⋯): Zoom, Find in Page, Clear Browser Sessions */}
      {overflowOpen && !showInstallGuide ? (
        <div
          ref={overflowMenuRef}
          className="hi0-browser-menu hi0-browser-menu--overflow"
          role="menu"
          aria-label={t('browser.moreActions')}
          onPointerDown={(ev) => ev.stopPropagation()}
        >
          {onZoomChange ? (
            <div className="hi0-browser-menu__zoom-row">
              <span>{t('browser.zoom.label')}</span>
              <div className="hi0-browser-menu__zoom-controls">
                <button
                  type="button"
                  className="hi0-browser-menu__zoom-btn"
                  disabled={zoom <= BROWSER_ZOOM_STEPS[0]}
                  aria-label={t('browser.zoom.out')}
                  title={t('browser.zoom.out')}
                  onClick={() => onZoomChange(stepBrowserZoom(zoom, 'out'))}
                >
                  <Minus size={12} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="hi0-browser-menu__zoom-btn"
                  aria-label={t('browser.zoom.reset')}
                  title={t('browser.zoom.reset')}
                  onClick={() => onZoomChange(1)}
                >
                  {zoomPercent}%
                </button>
                <button
                  type="button"
                  className="hi0-browser-menu__zoom-btn"
                  disabled={zoom >= BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1]}
                  aria-label={t('browser.zoom.in')}
                  title={t('browser.zoom.in')}
                  onClick={() => onZoomChange(stepBrowserZoom(zoom, 'in'))}
                >
                  <Plus size={12} strokeWidth={2} />
                </button>
              </div>
            </div>
          ) : null}

          {onFindInPage ? (
            <button
              type="button"
              role="menuitem"
              className="hi0-browser-menu__item"
              disabled={!activeTab || isNewTab}
              onClick={() => {
                setOverflowOpen(false);
                setFindOpen(true);
              }}
            >
              <Search size={13.5} strokeWidth={1.85} aria-hidden="true" />
              <span className="hi0-browser-menu__item-label">{t('browser.findInPage')}</span>
              <span className="hi0-browser-menu__kbd">{modKey}F</span>
            </button>
          ) : null}

          {canClearSession && onClearBrowserData ? (
            <>
              <div className="hi0-browser-menu__divider" role="separator" />
              {confirmClear ? (
                <div className="hi0-browser-menu__confirm">
                  <div className="hi0-browser-menu__confirm-text">
                    {t('browser.clearSessionsConfirm')}
                  </div>
                  <div className="hi0-browser-menu__confirm-actions">
                    <button
                      type="button"
                      className="hi0-browser-menu__confirm-btn"
                      disabled={clearingSession}
                      onClick={() => setConfirmClear(false)}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      className="hi0-browser-menu__confirm-btn hi0-browser-menu__confirm-btn--danger"
                      disabled={clearingSession}
                      onClick={() => {
                        setClearingSession(true);
                        void onClearBrowserData().finally(() => {
                          setClearingSession(false);
                          setConfirmClear(false);
                          setOverflowOpen(false);
                        });
                      }}
                    >
                      {t('browser.clearSessionsAction')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="hi0-browser-menu__item hi0-browser-menu__item--danger"
                  onClick={() => setConfirmClear(true)}
                >
                  <Trash2 size={13.5} strokeWidth={1.85} aria-hidden="true" />
                  <span className="hi0-browser-menu__item-label">{t('browser.clearSessions')}</span>
                </button>
              )}
            </>
          ) : null}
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

          {canOpenExternal && activeTab?.url ? (
            <>
              <div className="hi0-browser-menu__divider" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="hi0-browser-menu__item"
                onClick={() => {
                  const target = activeTab.url;
                  onDismissContextMenu?.();
                  openExternal(target);
                }}
              >
                <ExternalLink size={13.5} strokeWidth={1.85} aria-hidden="true" />
                <span className="hi0-browser-menu__item-label">{t('browser.openInHost')}</span>
              </button>
            </>
          ) : null}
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

      {/* Direct edge-to-edge live browser surface or Install Host Browser guide card */}
      <div ref={viewportRef} className="hi0-browser-viewport">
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
        ) : (
          <>
            {viewportSlot}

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

            {/* Floating Find-in-Page Bar (⌘F) */}
            {findOpen && !isNewTab ? (
              <div
                className="hi0-browser-findbar"
                role="search"
                aria-label={t('browser.findInPage')}
                onPointerDown={(ev) => ev.stopPropagation()}
              >
                <label htmlFor={findInputId} className="hi0-sr-only">
                  {t('browser.findPlaceholder')}
                </label>
                <input
                  id={findInputId}
                  ref={findInputRef}
                  type="text"
                  className="hi0-browser-findbar__input"
                  value={findQuery}
                  placeholder={t('browser.findPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(ev) => {
                    const next = ev.target.value;
                    setFindQuery(next);
                    runFind(next, false);
                  }}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === 'Escape') {
                      ev.preventDefault();
                      closeFindBar();
                      return;
                    }
                    if (ev.key === 'Enter') {
                      ev.preventDefault();
                      if (isImeConfirmKey(ev)) return;
                      runFind(findQuery, ev.shiftKey);
                    }
                  }}
                  onKeyUp={(ev) => ev.stopPropagation()}
                />
                {findQuery ? (
                  <span className="hi0-browser-findbar__count">
                    {findMatches.total > 0
                      ? `${findMatches.current} / ${findMatches.total}`
                      : '0 / 0'}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="hi0-browser-findbar__btn"
                  disabled={!findQuery}
                  aria-label={t('browser.findPrev')}
                  title={t('browser.findPrev')}
                  onClick={() => runFind(findQuery, true)}
                >
                  <ChevronUp size={14} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="hi0-browser-findbar__btn"
                  disabled={!findQuery}
                  aria-label={t('browser.findNext')}
                  title={t('browser.findNext')}
                  onClick={() => runFind(findQuery, false)}
                >
                  <ChevronDown size={14} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className="hi0-browser-findbar__btn"
                  aria-label={t('common.close')}
                  title={t('common.close')}
                  onClick={closeFindBar}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              </div>
            ) : null}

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

            {viewportOverlay}
          </>
        )}
      </div>

      {!maximized && (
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
