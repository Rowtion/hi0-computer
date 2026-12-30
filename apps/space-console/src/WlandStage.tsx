import { memo, Suspense, useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { createPortal } from 'react-dom';
import { Upload } from 'lucide-react';
import { useLiveAnnouncer } from './ui';
import { sharedHumanInputCoordinator } from './managed-agent/human-input-coordinator';
import {
  createWland,
  createWsLink,
  ROLE_TOPLEVEL,
  setSelectionText,
  type ViewWindow,
  type WindowEntry,
  type Wland,
} from 'wland/client';
import wasmUrl from 'wland/wland.wasm?url';
import type { ControlState } from '@hi0/protocol';
import type { LiveActivityHighlight } from './types/activity';
import { AgentPointerOverlay } from './components/AgentPointerOverlay';
import { ModalSuspenseFallback } from './components/ModalSuspenseFallback';
import { SurfaceErrorBoundary } from './components/SurfaceErrorBoundary';
import { renderFirstPartyTitlebarIconSvg } from './AppIcon';
import {
  findMatchingWindows,
  formatAppTitle,
  resolveWindowAppBadge,
  type GuestAppInfo,
} from './app-catalog';
import {
  computeAgentStageWindowFits,
  computeSnapRect,
  computeWaylandDragFrame,
  createRafCoalescer,
  createStageBoundsGuard,
  resolveNextViewportSize,
  type AgentStageWindowInput,
  type DragSnapZone,
  type SnapSide,
  type ViewportSize,
  type WindowRect,
} from './window-layout';
import {
  buildBrowserTabSnapshotUrl,
  isNewTabBrowserUrl,
  makeSpatialWaylandCardId,
  resolveEffectiveBrowserLayoutMode,
  type BrowserContextMenuState,
  type BrowserHistoryAction,
  type BrowserRect,
  type BrowserStageLayoutMode,
  type BrowserTabItem,
  type SpatialWaylandCardItem,
  type WaylandCanvasProjection,
} from './components/hi0-browser-helpers';
import {
  matchBrowserTabBySourceUrl,
  resolveOptimalSafeInsetsForObstacle,
  type ViewportObstacleBox,
} from './components/spatial-browser-canvas';
import type { SpatialTaskWindowData } from './components/SpatialTaskWindowCard';
import {
  computeContainedRect,
  createHostBrowserWindowEntry,
  HOST_BROWSER_HIDDEN_SLEEP_MS,
  reconcileHostBrowserTabs,
  resolveHostBrowserPointerHighlight,
  resolveHostBrowserSurfaceHandoff,
  shouldHideWaylandStatusPill,
  shouldSleepHostBrowserStream,
  useHostBrowserController,
  type HostBrowserActiveSurface,
  type HostBrowserContextRequest,
} from './components/host-browser-helpers';
import {
  DesktopAudioPlayer,
  shouldRunDesktopAudioStream,
  type DesktopAudioState,
} from './lib/desktop-audio-player';
import {
  isWaylandDisplayPaused,
  shouldConnectWaylandDisplay,
} from './lib/display-lifecycle';
import { detectNonUsKeymap } from './lib/keyboard-layout';
import type { VmLifecycleState } from './stores/hub-status-store';
import { lazyWithReload } from './lib/lazy-with-reload';

const preloadBrowserWindowChunks = (): void => {
  void import('./components/Hi0BrowserWindow').catch(() => {});
  void import('./components/HostBrowserViewport').catch(() => {});
};

const Hi0BrowserWindow = lazyWithReload(() =>
  import('./components/Hi0BrowserWindow').then((mod) => ({ default: mod.Hi0BrowserWindow })),
);
const HostBrowserViewport = lazyWithReload(() =>
  import('./components/HostBrowserViewport').then((mod) => ({ default: mod.HostBrowserViewport })),
);
import { t, useI18n } from './i18n';
import {
  appendViewerTokenToUrl,
  hubFetch,
  requestMcpViewerTokenRefresh,
} from './lib/hub-auth';
import { useActionFeedback } from './lib/action-feedback';
import {
  convertImageBlobToPng,
  copyImageToClipboard,
  copyTextToClipboard,
  extractPastedImageBlob,
  MAX_CLIPBOARD_IMAGE_BYTES,
  type ConvertImageBlobToPngFailureReason,
  type CopyImageToClipboardFailureReason,
} from './lib/clipboard';
import { useWslInstaller } from './lib/use-wsl-installer';
import {
  hasDraggedFiles,
  uploadSpaceFiles,
  type SpaceUploadBatchResult,
  type SpaceUploadProgress,
} from './lib/space-upload';
import {
  buildWindowActionMenuItems,
  computeNudgedWindowRect,
  computePresetWindowRect,
  computeResizedWindowRect,
} from './lib/window-actions';
import type { ContextMenuState } from './SystemContextMenu';
import {
  dismissSpatialDeliverable,
  useSpatialDeliverables,
} from './managed-agent/spatial-deliverable-store';

export type RuntimeAppId = string;

interface RendererStats {
  webgl: number;
  canvas2d: number;
}

interface AgentStageIdentity {
  label: string;
  color: string;
  actionSummary?: string;
  working: boolean;
}

export interface StageBootstrapIssue {
  phase: 'error' | 'need_container_cli';
  runtimeEngine?: 'apple-container' | 'wsl2' | 'docker' | 'podman';
  needsReboot?: boolean;
  error: string | null;
  errorCode: string | null;
  containerDownloadUrl?: string;
}

interface SpatialStageWindowItem {
  id: string;
  kind: 'browser-tab' | 'wayland' | 'deliverable';
  title: string;
  subtitle?: string;
  url?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  appId: string;
  app?: GuestAppInfo | null;
  tabId?: string;
  waylandKey?: string;
  outputId?: string;
  snapshotUrl?: string | null;
  isNewTab?: boolean;
}

export interface ActiveBrowserCanvasSummary {
  tabCount: number;
  minimized: boolean;
  stageVisible: boolean;
  overviewActive: boolean;
  titles: readonly string[];
  restoreCanvas: (preferOverview?: boolean) => void;
  waylandWindowCount: number;
  waylandTitles: readonly string[];
  switchToWaylandDesktop: () => void;
  stageItems: readonly SpatialStageWindowItem[];
  parkToDesktop: () => void;
  restoreStageItem: (item: SpatialStageWindowItem) => void;
  closeStageItem: (item: SpatialStageWindowItem) => void;
}

export interface WlandStageProps {
  waylandReady: boolean;
  vmLifecycleState?: VmLifecycleState;
  systemWaking?: boolean;
  controlState: ControlState;
  clientId?: string;
  bootstrapIssue?: StageBootstrapIssue | null;
  retryingBootstrap?: boolean;
  onRetryBootstrap?: () => void;
  onChooseSpaceFolder?: () => void;
  onOpenExternalUrl?: (url: string) => void;
  apps?: readonly GuestAppInfo[];
  agentIdentity?: AgentStageIdentity | null;
  actionHighlight?: LiveActivityHighlight | null;
  nativeFocused?: boolean;
  allocateWindowZ?: () => number;
  getTopWindowZ?: () => number;
  onWaylandWindowFocus?: () => void;
  onWlandReady?: (wl: Wland | null) => void;
  onWindowsChange?: (windows: WindowEntry[], stats: RendererStats) => void;
  onHostBrowserOpenReady?: (openHostBrowser: ((url?: string) => Promise<boolean>) | null) => void;
  onOpenContextMenu?: (menu: ContextMenuState) => void;
  onBrowserCanvasSummaryChange?: (summary: ActiveBrowserCanvasSummary) => void;
  floatingObstacleRect?: ViewportObstacleBox | null;
  highlightedSourceUrl?: string | null;
  /** Optional live window-level Agent Task Card sharing the Unified Spatial Canvas strip. */
  spatialTaskWindow?: SpatialTaskWindowData | null;
  /** Callback invoked after OS files are dropped and uploaded to /workspace/input. */
  onFilesUploaded?: (result: SpaceUploadBatchResult) => void;
  /** True while Spirit Orb Gemini Live voice capture is active (ducks guest desktop audio). */
  spiritOrbVoiceActive?: boolean;
  /** Active Virtual Desktop ID (`'home'` for Desktop 0, session ID for Task Desktop, `'ext:<client>'` for External MCP Agent). */
  activeDesktopId?: 'home' | string;
  /** Session IDs of currently open Task Desktops (used to isolate Task Desktop tabs from Home Desktop). */
  openTaskDesktopIds?: readonly string[];
  /** True while the floating Right Companion OS Sheet is open (gently nudges stage windows left). */
  companionOpen?: boolean;
  /** Screen edge where the Companion OS Sheet is docked (`'right'` by default). */
  companionSide?: 'left' | 'right';
  /** True while a top floating strip (Top Agent-Spaces Bar / Dynamic Island banner) sits above the stage. */
  topStripVisible?: boolean;
}

interface AgentWindowGeometry {
  key: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const TITLEBAR_HEIGHT = 34;
const DOCK_CLEARANCE = 76;
const MAXIMIZE_TOP_OFFSET = 60;
const MAXIMIZE_SIDE_INSET = 12;
const HOST_BROWSER_WINDOW_KEY = '__hi0_browser__';

type WaylandStageSyncCallback = (info: {
  visibleWaylandCount: number;
  waylandWindowZIndices: number[];
  waylandActivatedInAgentControl: boolean;
}) => void;

interface WindowZCoordinator {
  windowZMap: Map<string, number>;
  nativeFocused: boolean;
  raiseKey: (key: string, el?: HTMLElement | null, notifyFocus?: boolean) => number;
  getOrAssignKey: (key: string, notifyIfNew?: boolean) => number;
  bindPointerRaise: (vw: ViewWindow) => void;
}

function getStageViewport(host: HTMLElement | null): ViewportSize {
  return {
    width: host?.clientWidth || window.innerWidth,
    height: host?.clientHeight || window.innerHeight,
  };
}

const SHADOW_STRIP_VERTICAL_CHROME = 120;
let lastReportedShadowViewport = '';
let shadowViewportSyncTimer: number | undefined;

function scheduleShadowViewportSync(width: number, decoratedWorkH: number): void {
  if (document.visibilityState !== 'visible') return;
  // Never let narrow preview/side-pane tabs crush the Agent's shared desktop viewport
  if (width < 1024) return;
  const shadowW = Math.max(1024, Math.min(3840, Math.round(width)));
  const shadowH = Math.max(640, Math.min(2160, Math.round(decoratedWorkH + SHADOW_STRIP_VERTICAL_CHROME)));
  const sig = `${shadowW}x${shadowH}`;
  if (sig === lastReportedShadowViewport) return;
  if (shadowViewportSyncTimer !== undefined) {
    window.clearTimeout(shadowViewportSyncTimer);
  }
  shadowViewportSyncTimer = window.setTimeout(() => {
    shadowViewportSyncTimer = undefined;
    if (document.visibilityState !== 'visible') return;
    lastReportedShadowViewport = sig;
    void hubFetch('/api/stage/viewport', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ width: shadowW, height: shadowH }),
    }).catch(() => undefined);
  }, 180);
}

const applyStageEngineBounds = createStageBoundsGuard<Wland>();

function syncStageBounds(wl: Wland, host: HTMLElement | null): void {
  const vp = getStageViewport(host);
  const w = Math.max(320, Math.round(vp.width));
  const h = Math.max(240, Math.round(vp.height));
  const workW = Math.max(320, w - MAXIMIZE_SIDE_INSET * 2);
  const workH = Math.max(200, h - MAXIMIZE_TOP_OFFSET - DOCK_CLEARANCE);
  const decoratedWorkH = Math.max(200, workH - TITLEBAR_HEIGHT);
  // Hi0 wraps EVERY non-fullscreen window (both SSD and GTK/Electron CSD) with a 34px server titlebar,
  // so both client-side and decorated bounds must use decoratedWorkH to stay cleanly above the bottom Dock.
  applyStageEngineBounds(wl, workW, decoratedWorkH);
  scheduleShadowViewportSync(w, decoratedWorkH);
}

function applyWindowRect(wl: Wland, viewWin: ViewWindow, rect: WindowRect): void {
  viewWin.element.style.left = `${rect.x}px`;
  viewWin.element.style.top = `${rect.y}px`;
  wl.engine.setWindowPosition(viewWin.conn, viewWin.surface, rect.x, rect.y);
  wl.engine.requestResize(viewWin.conn, viewWin.surface, rect.width, rect.height);
}

function makeFallbackWindowAppGlyph(): SVGSVGElement {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('hi0-win-app-fallback');

  const frame = document.createElementNS(svgNs, 'rect');
  frame.setAttribute('x', '2');
  frame.setAttribute('y', '2.5');
  frame.setAttribute('width', '12');
  frame.setAttribute('height', '11');
  frame.setAttribute('rx', '2.2');
  frame.setAttribute('stroke', 'currentColor');
  frame.setAttribute('stroke-width', '1.35');

  const top = document.createElementNS(svgNs, 'path');
  top.setAttribute('d', 'M2.5 5.8h11');
  top.setAttribute('stroke', 'currentColor');
  top.setAttribute('stroke-width', '1.2');

  svg.append(frame, top);
  return svg;
}

function makeWindowControlIcon(
  kind: 'menu' | 'minimize' | 'maximize' | 'restore' | 'fullscreen' | 'close',
): SVGSVGElement {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  if (kind === 'maximize') svg.classList.add('hi0-win-icon', 'hi0-win-icon--max');
  if (kind === 'restore') svg.classList.add('hi0-win-icon', 'hi0-win-icon--restore');

  if (kind === 'menu') {
    for (const cx of ['3', '7', '11']) {
      const dot = document.createElementNS(svgNs, 'circle');
      dot.setAttribute('cx', cx);
      dot.setAttribute('cy', '7');
      dot.setAttribute('r', '1.15');
      dot.setAttribute('fill', 'currentColor');
      svg.append(dot);
    }
  } else if (kind === 'minimize') {
    const line = document.createElementNS(svgNs, 'path');
    line.setAttribute('d', 'M2.25 7h9.5');
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '1.35');
    line.setAttribute('stroke-linecap', 'round');
    svg.append(line);
  } else if (kind === 'maximize') {
    const rect = document.createElementNS(svgNs, 'rect');
    rect.setAttribute('x', '2.5');
    rect.setAttribute('y', '2.5');
    rect.setAttribute('width', '9');
    rect.setAttribute('height', '9');
    rect.setAttribute('rx', '1.6');
    rect.setAttribute('stroke', 'currentColor');
    rect.setAttribute('stroke-width', '1.35');
    svg.append(rect);
  } else if (kind === 'restore') {
    const front = document.createElementNS(svgNs, 'rect');
    front.setAttribute('x', '2');
    front.setAttribute('y', '4.25');
    front.setAttribute('width', '7.25');
    front.setAttribute('height', '7.25');
    front.setAttribute('rx', '1.45');
    front.setAttribute('stroke', 'currentColor');
    front.setAttribute('stroke-width', '1.3');
    const back = document.createElementNS(svgNs, 'path');
    back.setAttribute(
      'd',
      'M4.6 4.25V3.1c0-.72.58-1.3 1.3-1.3h4.55c.72 0 1.3.58 1.3 1.3v4.55c0 .72-.58 1.3-1.3 1.3H9.25',
    );
    back.setAttribute('stroke', 'currentColor');
    back.setAttribute('stroke-width', '1.3');
    back.setAttribute('stroke-linecap', 'round');
    back.setAttribute('stroke-linejoin', 'round');
    svg.append(back, front);
  } else if (kind === 'fullscreen') {
    const corners = document.createElementNS(svgNs, 'path');
    corners.setAttribute('d', 'M2.5 5.3V2.5h2.8M11.5 8.7v2.8H8.7M8.7 2.5h2.8v2.8M5.3 11.5H2.5V8.7');
    corners.setAttribute('stroke', 'currentColor');
    corners.setAttribute('stroke-width', '1.3');
    corners.setAttribute('stroke-linecap', 'round');
    corners.setAttribute('stroke-linejoin', 'round');
    svg.append(corners);
  } else {
    const cross = document.createElementNS(svgNs, 'path');
    cross.setAttribute('d', 'M3 3l8 8M11 3l-8 8');
    cross.setAttribute('stroke', 'currentColor');
    cross.setAttribute('stroke-width', '1.35');
    cross.setAttribute('stroke-linecap', 'round');
    svg.append(cross);
  }
  return svg;
}

function attachWindowDecorations(
  wl: Wland,
  viewWin: ViewWindow,
  apps: readonly GuestAppInfo[],
  onMinimizeKey: (key: string) => void,
  onRestoreKey: (key: string) => void,
  onSnapKey: (key: string, side: SnapSide) => void,
  onDragSnapChange: (zone: DragSnapZone) => void,
  onOpenWindowMenu?: (key: string, anchor: { x: number; y: number }, triggerEl: HTMLElement | null) => void,
  isAgentReadOnly = false,
): void {
  const el = viewWin.element;
  const hasChrome = !viewWin.fullscreen;
  el.classList.add('hi0-window');
  el.dataset.decorated = String(hasChrome);
  el.dataset.clientDecorated = String(!viewWin.decorated);
  delete el.dataset.chromeStyle;
  el.dataset.maximized = String(viewWin.maximized);
  el.dataset.fullscreen = String(viewWin.fullscreen);

  if (!isAgentReadOnly && el.dataset.spatialCard !== 'true') {
    if (hasChrome && viewWin.maximized) {
      wl.engine.setWindowPosition(
        viewWin.conn,
        viewWin.surface,
        MAXIMIZE_SIDE_INSET,
        MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT,
      );
    } else if (hasChrome && !viewWin.maximized) {
      const minContentTop = Math.max(48, MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT);
      const rawLeft = parseFloat(el.style.left);
      const rawTop = parseFloat(el.style.top);
      const needsLeftClamp = Number.isFinite(rawLeft) && rawLeft < 16;
      const needsTopClamp = Number.isFinite(rawTop) && rawTop < minContentTop;
      if (needsLeftClamp || needsTopClamp) {
        const clampedX = needsLeftClamp ? 16 : rawLeft;
        const clampedY = needsTopClamp ? minContentTop : rawTop;
        if (needsLeftClamp) el.style.left = `${clampedX}px`;
        if (needsTopClamp) el.style.top = `${clampedY}px`;
        if (Number.isFinite(clampedX) && Number.isFinite(clampedY)) {
          wl.engine.setWindowPosition(viewWin.conn, viewWin.surface, clampedX, clampedY);
        }
      }
    }
  }

  let bar = el.querySelector<HTMLDivElement>(':scope > .hi0-win-bar');

  if (!hasChrome) {
    bar?.remove();
    el.querySelectorAll(':scope > .hi0-win-resize').forEach((n) => n.remove());
    return;
  }

  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'hi0-win-bar';

    const brand = document.createElement('span');
    brand.className = 'hi0-win-brand';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'hi0-win-app-icon-wrap';
    const iconImg = document.createElement('img');
    iconImg.className = 'hi0-win-app-icon';
    iconImg.alt = '';
    iconImg.draggable = false;
    iconImg.decoding = 'async';
    const fallbackGlyph = makeFallbackWindowAppGlyph();
    iconImg.addEventListener('load', () => {
      iconWrap.dataset.loaded = 'true';
    });
    iconImg.addEventListener('error', () => {
      iconWrap.dataset.loaded = 'false';
    });
    iconWrap.append(fallbackGlyph, iconImg);

    const titleSpan = document.createElement('span');
    titleSpan.className = 'hi0-win-title';
    brand.append(iconWrap, titleSpan);

    const controls = document.createElement('div');
    controls.className = 'hi0-win-controls';

    const makeBtn = (kind: 'menu' | 'minimize' | 'maximize' | 'close', label: string) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `hi0-win-ghost hi0-win-ghost--${kind}`;
      btn.setAttribute('aria-label', label);
      btn.title = label;
      btn.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
      });
      return btn;
    };

    const menuBtn = makeBtn('menu', t('stage.window.actionsMenuAria'));
    menuBtn.setAttribute('aria-haspopup', 'menu');
    menuBtn.appendChild(makeWindowControlIcon('menu'));
    menuBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const bounds = menuBtn.getBoundingClientRect();
      onOpenWindowMenu?.(
        viewWin.key,
        { x: Math.round(bounds.left), y: Math.round(bounds.bottom + 4) },
        menuBtn,
      );
    });

    const minBtn = makeBtn('minimize', t('stage.window.minimize'));
    minBtn.appendChild(makeWindowControlIcon('minimize'));
    minBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onMinimizeKey(viewWin.key);
    });

    const applyMaximizeToggle = (forceOn?: boolean) => {
      const current = wl.windows().find((w) => w.key === viewWin.key);
      if (!current) return;
      onRestoreKey(viewWin.key);
      syncStageBounds(wl, el.parentElement);
      current.setMaximized(forceOn ?? !current.maximized);
    };

    const maxBtn = makeBtn('maximize', t('stage.window.maximizeToggle'));
    maxBtn.append(makeWindowControlIcon('maximize'), makeWindowControlIcon('restore'));
    maxBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      applyMaximizeToggle();
    });

    const closeBtn = makeBtn('close', t('common.close'));
    closeBtn.appendChild(makeWindowControlIcon('close'));
    closeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const current = wl.windows().find((w) => w.key === viewWin.key);
      current?.close();
    });

    controls.append(menuBtn, minBtn, maxBtn, closeBtn);
    bar.append(brand, controls);

    bar.addEventListener('keydown', (ev) => {
      if (!((ev.shiftKey && ev.key === 'F10') || ev.key === 'ContextMenu')) return;
      ev.preventDefault();
      ev.stopPropagation();
      const triggerEl = ev.target instanceof HTMLElement ? ev.target : menuBtn;
      const bounds = triggerEl.getBoundingClientRect();
      onOpenWindowMenu?.(
        viewWin.key,
        { x: Math.round(bounds.left), y: Math.round(bounds.bottom + 4) },
        triggerEl,
      );
    });

    bar.addEventListener('dblclick', (ev) => {
      if ((ev.target as HTMLElement).closest('button')) return;
      applyMaximizeToggle();
    });

    bar.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || (ev.target as HTMLElement).closest('button')) return;
      ev.preventDefault();
      ev.stopPropagation();
      const current = wl.windows().find((w) => w.key === viewWin.key);
      current?.raise();
      if (current?.maximized || current?.fullscreen) return;

      const host = el.parentElement;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startLeft = el.offsetLeft;
      const startTop = el.offsetTop;
      const hostWidth = host ? host.clientWidth : null;
      const hostHeight = host ? host.clientHeight : null;
      const dragSnapshot = {
        startX,
        startY,
        startLeft,
        startTop,
        elWidth: el.offsetWidth,
        hostWidth,
        hostHeight,
        viewportWidth: hostWidth || window.innerWidth,
        minContentTop: MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT,
      };
      const pointerId = ev.pointerId;
      let activeSnapZone: DragSnapZone = null;
      let lastLeft = startLeft;
      let lastTop = startTop;
      let hasMoved = false;
      let finished = false;
      bar!.setPointerCapture(pointerId);

      const rafBatch = createRafCoalescer<{ clientX: number; clientY: number }>(({ clientX, clientY }) => {
        const frame = computeWaylandDragFrame(dragSnapshot, clientX, clientY);
        lastLeft = frame.left;
        lastTop = frame.top;
        hasMoved = true;
        el.style.transform = `translate3d(${frame.translateX}px, ${frame.translateY}px, 0)`;
        wl.engine.setWindowPosition(viewWin.conn, viewWin.surface, frame.left, frame.top);

        if (frame.snapZone !== activeSnapZone) {
          activeSnapZone = frame.snapZone;
          onDragSnapChange(frame.snapZone);
        }
      });

      const onMove = (mv: PointerEvent) => {
        if (mv.pointerId !== pointerId) return;
        rafBatch.schedule({ clientX: mv.clientX, clientY: mv.clientY });
      };

      const finish = (shouldFlushAndSnap: boolean) => {
        if (finished) return;
        finished = true;
        bar!.removeEventListener('pointermove', onMove);
        bar!.removeEventListener('pointerup', onUp);
        bar!.removeEventListener('pointercancel', onCancel);
        bar!.removeEventListener('lostpointercapture', onCancel);
        if (shouldFlushAndSnap) {
          rafBatch.flush();
        } else {
          rafBatch.cancel();
        }
        if (hasMoved) {
          el.style.transform = '';
          el.style.left = `${lastLeft}px`;
          el.style.top = `${lastTop}px`;
        }
        try {
          bar!.releasePointerCapture(pointerId);
        } catch {
          // Ignore
        }
        const finalZone = activeSnapZone;
        activeSnapZone = null;
        onDragSnapChange(null);
        if (shouldFlushAndSnap) {
          if (finalZone === 'left' || finalZone === 'right') {
            onSnapKey(viewWin.key, finalZone);
          } else if (finalZone === 'maximize') {
            applyMaximizeToggle(true);
          }
        }
      };

      const onUp = (up: PointerEvent) => {
        if (up.pointerId !== pointerId) return;
        finish(true);
      };

      const onCancel = (cancelEv: PointerEvent) => {
        if (cancelEv.pointerId !== pointerId) return;
        finish(false);
      };

      bar!.addEventListener('pointermove', onMove);
      bar!.addEventListener('pointerup', onUp);
      bar!.addEventListener('pointercancel', onCancel);
      bar!.addEventListener('lostpointercapture', onCancel);
    });

    el.appendChild(bar);

    for (const edge of ['e', 's', 'se'] as const) {
      const handle = document.createElement('div');
      handle.className = `hi0-win-resize hi0-win-resize--${edge}`;
      handle.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        const current = wl.windows().find((w) => w.key === viewWin.key);
        current?.raise();
        if (current?.maximized || current?.fullscreen) return;

        const startX = ev.clientX;
        const startY = ev.clientY;
        const startW = el.offsetWidth;
        const startH = el.offsetHeight;
        const pointerId = ev.pointerId;
        let lastW = startW;
        let lastH = startH;
        let queued = false;
        handle.setPointerCapture(pointerId);

        const onMove = (mv: PointerEvent) => {
          if (mv.pointerId !== pointerId) return;
          if (edge === 'e' || edge === 'se') {
            lastW = Math.max(320, startW + (mv.clientX - startX));
          }
          if (edge === 's' || edge === 'se') {
            lastH = Math.max(220, startH + (mv.clientY - startY));
          }
          if (!queued) {
            queued = true;
            requestAnimationFrame(() => {
              queued = false;
              wl.engine.requestResize(viewWin.conn, viewWin.surface, lastW, lastH);
            });
          }
        };

        const onUp = (up: PointerEvent) => {
          if (up.pointerId !== pointerId) return;
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
          handle.removeEventListener('pointercancel', onUp);
          wl.engine.requestResize(viewWin.conn, viewWin.surface, lastW, lastH);
          try {
            handle.releasePointerCapture(pointerId);
          } catch {
            // Ignore
          }
        };

        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
        handle.addEventListener('pointercancel', onUp);
      });
      el.appendChild(handle);
    }
  }

  const badge = resolveWindowAppBadge(viewWin.appId, apps, viewWin.title);
  const titleEl = bar.querySelector<HTMLSpanElement>('.hi0-win-title');
  if (titleEl && titleEl.textContent !== badge.label) {
    titleEl.textContent = badge.label;
  }
  const menuBtnEl = bar.querySelector<HTMLButtonElement>('.hi0-win-ghost--menu');
  if (menuBtnEl) {
    const label = t('stage.window.actionsMenuAria');
    menuBtnEl.setAttribute('aria-label', label);
    menuBtnEl.title = label;
  }
  const minBtnEl = bar.querySelector<HTMLButtonElement>('.hi0-win-ghost--minimize');
  if (minBtnEl) {
    const label = t('stage.window.minimize');
    minBtnEl.setAttribute('aria-label', label);
    minBtnEl.title = label;
  }
  const maxBtnEl = bar.querySelector<HTMLButtonElement>('.hi0-win-ghost--maximize');
  if (maxBtnEl) {
    const label = t('stage.window.maximizeToggle');
    maxBtnEl.setAttribute('aria-label', label);
    maxBtnEl.title = label;
  }
  const closeBtnEl = bar.querySelector<HTMLButtonElement>('.hi0-win-ghost--close');
  if (closeBtnEl) {
    const label = t('common.close');
    closeBtnEl.setAttribute('aria-label', label);
    closeBtnEl.title = label;
  }
  const iconWrap = bar.querySelector<HTMLSpanElement>('.hi0-win-app-icon-wrap');
  const iconImg = bar.querySelector<HTMLImageElement>('.hi0-win-app-icon');
  if (iconWrap && iconImg) {
    const firstPartySvg = renderFirstPartyTitlebarIconSvg(badge.id, 18, badge.url);
    const svgKey = `${badge.id}|${badge.url ?? ''}`;
    if (firstPartySvg) {
      if (iconWrap.dataset.firstPartyId !== svgKey) {
        iconWrap.dataset.firstParty = 'true';
        iconWrap.dataset.firstPartyId = svgKey;
        iconWrap.dataset.loaded = 'true';
        let svgSlot = iconWrap.querySelector<HTMLSpanElement>('.hi0-win-app-svg');
        if (!svgSlot) {
          svgSlot = document.createElement('span');
          svgSlot.className = 'hi0-win-app-svg';
          iconWrap.appendChild(svgSlot);
        }
        svgSlot.innerHTML = firstPartySvg;
      }
    } else {
      delete iconWrap.dataset.firstParty;
      delete iconWrap.dataset.firstPartyId;
      const existingSlot = iconWrap.querySelector('.hi0-win-app-svg');
      if (existingSlot) existingSlot.remove();
      const nextSrc = badge.iconUrl ?? '';
      if (iconWrap.dataset.iconSrc !== nextSrc) {
        iconWrap.dataset.iconSrc = nextSrc;
        if (nextSrc) {
          iconWrap.dataset.loaded = 'pending';
          iconImg.src = nextSrc;
        } else {
          iconWrap.dataset.loaded = 'false';
          iconImg.removeAttribute('src');
        }
      }
    }
  }
}

function snapWindowByKey(
  wl: Wland,
  key: string,
  side: SnapSide,
  viewport: ViewportSize,
  pendingSnaps: Map<string, SnapSide>,
): void {
  const entry = wl.windows().find((w) => w.key === key);
  const viewWin = wl.view.windows().find((w) => w.key === key);
  if (!entry || !viewWin) return;

  entry.raise();
  if (viewWin.maximized || viewWin.fullscreen || entry.maximized || entry.fullscreen) {
    pendingSnaps.set(key, side);
    if (viewWin.fullscreen || entry.fullscreen) entry.setFullscreen(false);
    if (viewWin.maximized || entry.maximized) entry.setMaximized(false);
    return;
  }

  pendingSnaps.delete(key);
  applyWindowRect(wl, viewWin, computeSnapRect(side, viewport));
}

function isInternalWaylandUtilitySurface(entry: Pick<WindowEntry, 'appId' | 'title'>): boolean {
  const appId = entry.appId.trim().toLowerCase();
  const title = entry.title.trim().toLowerCase();
  return (
    appId === 'wl-clipboard' ||
    appId === 'wl-copy' ||
    appId === 'wl-paste' ||
    title === 'wl-clipboard' ||
    title === 'wl-copy' ||
    title === 'wl-paste'
  );
}

function syncAllWindows(
  wl: Wland,
  apps: readonly GuestAppInfo[],
  controlState: ControlState,
  hiddenKeys: Set<string>,
  knownKeys: Set<string>,
  initializedKnownKeys: { current: boolean },
  lastFocusedRef: { current: string | null },
  pendingSnaps: Map<string, SnapSide>,
  hostEl: HTMLElement | null,
  onNotify: () => void,
  onDragSnapChange: (zone: DragSnapZone) => void,
  zCoord: WindowZCoordinator,
  onWaylandStageSync?: WaylandStageSyncCallback,
  onOpenWindowMenu?: (key: string, anchor: { x: number; y: number }, triggerEl: HTMLElement | null) => void,
  isUnifiedSpatialStage = false,
): WindowEntry[] {
  const allEntries = wl.windows();
  const utilityKeys = new Set(
    allEntries.filter(isInternalWaylandUtilitySurface).map((e) => e.key),
  );
  const entries = allEntries.filter((e) => !utilityKeys.has(e.key));
  const activeKeys = new Set(entries.map((e) => e.key));
  for (const key of hiddenKeys) {
    if (!activeKeys.has(key)) hiddenKeys.delete(key);
  }
  for (const key of knownKeys) {
    if (!activeKeys.has(key)) knownKeys.delete(key);
  }
  for (const key of pendingSnaps.keys()) {
    if (!activeKeys.has(key)) pendingSnaps.delete(key);
  }
  for (const key of zCoord.windowZMap.keys()) {
    if (key !== HOST_BROWSER_WINDOW_KEY && !activeKeys.has(key)) {
      zCoord.windowZMap.delete(key);
    }
  }
  if (lastFocusedRef.current && (!activeKeys.has(lastFocusedRef.current) || hiddenKeys.has(lastFocusedRef.current))) {
    lastFocusedRef.current = null;
  }

  for (const e of entries) {
    if (e.focused && !e.minimized && !hiddenKeys.has(e.key)) {
      lastFocusedRef.current = e.key;
    }
  }
  if (!lastFocusedRef.current) {
    const firstVisible = entries.find((e) => !e.minimized && !hiddenKeys.has(e.key));
    if (firstVisible) lastFocusedRef.current = firstVisible.key;
  }

  const anyFocused = entries.some((e) => e.focused && !e.minimized && !hiddenKeys.has(e.key));
  const viewByKey = new Map(wl.view.windows().map((vw) => [vw.key, vw]));
  const wasInitialized = initializedKnownKeys.current;
  const newlyMappedStandaloneKeys = new Set<string>();
  if (wasInitialized) {
    for (const e of entries) {
      if (!e.minimized && !hiddenKeys.has(e.key) && !knownKeys.has(e.key)) {
        newlyMappedStandaloneKeys.add(e.key);
      }
    }
  }

  if (initializedKnownKeys.current && controlState !== 'AGENT_CONTROL' && !isUnifiedSpatialStage) {
    const visibleEntries = entries.filter((e) => !e.minimized && !hiddenKeys.has(e.key));
    const newlyAppeared = visibleEntries.filter((e) => !knownKeys.has(e.key));
    const existingVisible = visibleEntries.filter((e) => knownKeys.has(e.key));
    if (newlyAppeared.length > 0) {
      const vp = getStageViewport(hostEl);
      const minContentTop = MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT;
      const maxWorkW = Math.max(320, vp.width - MAXIMIZE_SIDE_INSET * 2);
      const maxWorkH = Math.max(200, vp.height - minContentTop - DOCK_CLEARANCE);
      const comfortMaxW = Math.min(maxWorkW, Math.max(540, Math.round(vp.width * 0.74)), 1040);
      const comfortMaxH = Math.min(maxWorkH, Math.max(360, Math.round(maxWorkH * 0.80)), 640);
      for (let i = 0; i < newlyAppeared.length; i++) {
        const entry = newlyAppeared[i];
        const vw = viewByKey.get(entry.key);
        if (!vw || entry.maximized || entry.fullscreen || vw.maximized || vw.fullscreen) continue;
        const rawW = vw.element.offsetWidth || comfortMaxW;
        const rawH = vw.element.offsetHeight || comfortMaxH;
        const winW = Math.min(rawW, comfortMaxW);
        const winH = Math.min(rawH, comfortMaxH);
        const needsClampResize = rawW > comfortMaxW || rawH > comfortMaxH;
        const maxX = Math.max(MAXIMIZE_SIDE_INSET, vp.width - winW - MAXIMIZE_SIDE_INSET);
        const maxY = Math.max(minContentTop, vp.height - winH - DOCK_CLEARANCE);
        if (existingVisible.length > 0) {
          const step = (existingVisible.length + i) % 6;
          const baseX = Math.max(MAXIMIZE_SIDE_INSET, Math.round((vp.width - winW) / 2) - 42);
          const baseY = Math.max(minContentTop + 8, Math.round(minContentTop + (maxWorkH - winH) / 2) - 16);
          const nextX = Math.min(maxX, baseX + step * 28);
          const nextY = Math.min(maxY, baseY + step * 26);
          vw.element.style.left = `${nextX}px`;
          vw.element.style.top = `${nextY}px`;
          wl.engine.setWindowPosition(vw.conn, vw.surface, nextX, nextY);
        } else {
          const nextX = Math.max(MAXIMIZE_SIDE_INSET, Math.min(maxX, Math.round((vp.width - winW) / 2)));
          const nextY = Math.max(
            minContentTop + 8,
            Math.min(maxY, Math.round(minContentTop + (maxWorkH - winH) / 2)),
          );
          vw.element.style.left = `${nextX}px`;
          vw.element.style.top = `${nextY}px`;
          wl.engine.setWindowPosition(vw.conn, vw.surface, nextX, nextY);
        }
        if (needsClampResize) {
          wl.engine.requestResize(vw.conn, vw.surface, winW, winH);
        }
      }
    }
  }
  for (const e of entries) {
    knownKeys.add(e.key);
  }
  initializedKnownKeys.current = true;

  const minimizeKey = (key: string) => {
    const raw = wl.windows().find((w) => w.key === key);
    const vw = viewByKey.get(key) ?? wl.view.windows().find((w) => w.key === key);
    hiddenKeys.add(key);
    if (lastFocusedRef.current === key) lastFocusedRef.current = null;
    if (vw) {
      vw.element.style.display = 'none';
      vw.element.dataset.minimized = 'true';
    }
    if (raw) {
      raw.setVisible(false);
      raw.minimize();
      if (raw.focused) wl.input.blur();
    }
    onNotify();
  };

  const restoreKey = (key: string, focus: boolean) => {
    const raw = wl.windows().find((w) => w.key === key);
    const vw = viewByKey.get(key) ?? wl.view.windows().find((w) => w.key === key);
    hiddenKeys.delete(key);
    if (focus) lastFocusedRef.current = key;
    if (vw) {
      vw.element.style.display = '';
      vw.element.dataset.minimized = 'false';
    }
    if (raw) {
      raw.setVisible(true);
      if (raw.minimized) raw.restore();
      if (focus) raw.raise();
    }
    if (focus) {
      zCoord.raiseKey(key, vw?.element ?? null, true);
    }
    onNotify();
  };

  const snapKey = (key: string, side: SnapSide) => {
    restoreKey(key, true);
    snapWindowByKey(wl, key, side, getStageViewport(hostEl), pendingSnaps);
  };

  const isAgentReadOnly = controlState === 'AGENT_CONTROL';
  const stageVp = hostEl ? getStageViewport(hostEl) : null;
  const standaloneWindows: Array<{ vw: ViewWindow; isHidden: boolean; isFocused: boolean; effectiveZ: number }> = [];

  for (const vw of wl.view.windows()) {
    if (utilityKeys.has(vw.key)) {
      vw.element.style.display = 'none';
      vw.element.style.pointerEvents = 'none';
      vw.element.dataset.minimized = 'true';
      continue;
    }
    const raw = entries.find((e) => e.key === vw.key);
    if (hostEl && vw.element.parentElement !== hostEl) {
      hostEl.appendChild(vw.element);
    }

    const isHidden = Boolean(raw?.minimized) || hiddenKeys.has(vw.key);
    const isFocused =
      !zCoord.nativeFocused &&
      !isHidden &&
      (Boolean(raw?.focused) || (!anyFocused && vw.key === lastFocusedRef.current));
    const effectiveZ = zCoord.getOrAssignKey(vw.key, wasInitialized && !isHidden);
    zCoord.bindPointerRaise(vw);
    attachWindowDecorations(
      wl,
      vw,
      apps,
      minimizeKey,
      (k) => restoreKey(k, false),
      snapKey,
      onDragSnapChange,
      onOpenWindowMenu,
      isAgentReadOnly,
    );
    if (isUnifiedSpatialStage) {
      vw.element.dataset.spatialCard = 'true';
    } else {
      vw.element.style.zIndex = String(effectiveZ);
      vw.element.style.display = isHidden ? 'none' : '';
    }
    vw.element.dataset.minimized = String(isHidden);
    vw.element.dataset.focused = String(isFocused);
    vw.element.dataset.controlState = controlState;
    vw.element.dataset.agentActive = 'false';
    vw.element.dataset.agentBusy = 'false';
    standaloneWindows.push({ vw, isHidden, isFocused, effectiveZ });
  }

  // Uniformly fit all visible standalone Wayland windows during read-only AGENT_CONTROL
  // using their combined visual bounding box so split-screen left/right layouts never collapse.
  if (!isUnifiedSpatialStage) {
    if (isAgentReadOnly && stageVp) {
      const fitInputs: AgentStageWindowInput[] = [];
      for (const item of standaloneWindows) {
        if (item.isHidden) continue;
        const surfW = item.vw.element.offsetWidth;
        const surfH = item.vw.element.offsetHeight;
        if (surfW <= 0 || surfH <= 0) continue;
        fitInputs.push({
          key: item.vw.key,
          x: item.vw.element.offsetLeft,
          y: item.vw.element.offsetTop,
          width: surfW,
          height: surfH,
          titlebarHeight: item.vw.fullscreen ? 0 : TITLEBAR_HEIGHT,
        });
      }
      const fits = computeAgentStageWindowFits(fitInputs, stageVp);
      for (const item of standaloneWindows) {
        const fit = item.isHidden ? undefined : fits.get(item.vw.key);
        if (fit && fit.needsTransform) {
          item.vw.element.style.transformOrigin = 'top left';
          item.vw.element.style.transform = `translate3d(${fit.translateX}px, ${fit.translateY}px, 0) scale(${fit.scale})`;
        } else {
          item.vw.element.style.transform = '';
          item.vw.element.style.transformOrigin = '';
        }
      }
    } else {
      for (const item of standaloneWindows) {
        item.vw.element.style.transform = '';
        item.vw.element.style.transformOrigin = '';
      }
    }
  }

  if (onWaylandStageSync) {
    const visibleStandalone = standaloneWindows.filter((item) => !item.isHidden);
    const waylandActivatedInAgentControl =
      isAgentReadOnly &&
      visibleStandalone.some(
        (item) => item.isFocused || newlyMappedStandaloneKeys.has(item.vw.key),
      );
    onWaylandStageSync({
      visibleWaylandCount: visibleStandalone.length,
      waylandWindowZIndices: visibleStandalone.map((item) => item.effectiveZ),
      waylandActivatedInAgentControl,
    });
  }

  return entries.map((entry) => {
    const isHidden = entry.minimized || hiddenKeys.has(entry.key);
    const isFocused =
      !zCoord.nativeFocused &&
      !isHidden &&
      (entry.focused || (!anyFocused && entry.key === lastFocusedRef.current));
    return {
      ...entry,
      minimized: isHidden,
      focused: isFocused,
      raise() {
        restoreKey(entry.key, true);
      },
      restore() {
        restoreKey(entry.key, true);
      },
      minimize() {
        minimizeKey(entry.key);
      },
    };
  });
}

export const WlandStage = memo(function WlandStage({
  waylandReady,
  vmLifecycleState = 'running',
  systemWaking = false,
  controlState,
  clientId = 'local-console',
  bootstrapIssue = null,
  retryingBootstrap = false,
  onRetryBootstrap,
  onChooseSpaceFolder,
  onOpenExternalUrl,
  apps = [],
  agentIdentity = null,
  actionHighlight = null,
  nativeFocused = false,
  allocateWindowZ,
  getTopWindowZ,
  onWaylandWindowFocus,
  onWlandReady,
  onWindowsChange,
  onHostBrowserOpenReady,
  onOpenContextMenu,
  onBrowserCanvasSummaryChange,
  floatingObstacleRect = null,
  highlightedSourceUrl = null,
  spatialTaskWindow = null,
  onFilesUploaded,
  spiritOrbVoiceActive = false,
  activeDesktopId,
  openTaskDesktopIds,
  companionOpen = false,
  companionSide = 'right',
  topStripVisible = false,
}: WlandStageProps) {
  const { t, locale } = useI18n();
  const { pushToast, dismissToast, notifyWarning } = useActionFeedback();
  const tRef = useRef(t);
  tRef.current = t;
  const actionFeedbackRef = useRef({ pushToast, dismissToast, notifyWarning });
  actionFeedbackRef.current = { pushToast, dismissToast, notifyWarning };
  const [fileDropActive, setFileDropActive] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<SpaceUploadProgress | null>(null);
  const desktopAudioRef = useRef<DesktopAudioPlayer | null>(null);
  const [desktopAudioState, setDesktopAudioState] = useState<DesktopAudioState>(() => ({
    volume: 0.85,
    muted: false,
    connected: false,
    unlocked: false,
    ducked: false,
    decoderMode: 'unavailable',
  }));

  useEffect(() => {
    const player = new DesktopAudioPlayer({
      onStateChange: (next) => {
        setDesktopAudioState(next);
      },
    });
    desktopAudioRef.current = player;
    setDesktopAudioState(player.getState());
    return () => {
      desktopAudioRef.current = null;
      player.dispose();
    };
  }, []);

  useEffect(() => {
    const player = desktopAudioRef.current;
    if (!player) return;
    const shouldStream = shouldRunDesktopAudioStream({
      waylandReady,
      unlocked: desktopAudioState.unlocked,
      muted: desktopAudioState.muted,
    });
    if (shouldStream) {
      player.start();
    } else {
      player.stop();
    }
  }, [waylandReady, desktopAudioState.unlocked, desktopAudioState.muted]);

  useEffect(() => {
    desktopAudioRef.current?.setDucked(Boolean(spiritOrbVoiceActive));
  }, [spiritOrbVoiceActive]);

  useEffect(() => {
    if (typeof window === 'undefined' || !waylandReady || desktopAudioState.unlocked) return;
    const onFirstGesture = () => {
      void desktopAudioRef.current?.unlock();
    };
    window.addEventListener('pointerdown', onFirstGesture, { passive: true, capture: true });
    window.addEventListener('click', onFirstGesture, { passive: true, capture: true });
    window.addEventListener('keydown', onFirstGesture, { passive: true, capture: true });
    return () => {
      window.removeEventListener('pointerdown', onFirstGesture, true);
      window.removeEventListener('click', onFirstGesture, true);
      window.removeEventListener('keydown', onFirstGesture, true);
    };
  }, [desktopAudioState.unlocked, waylandReady]);

  const fileDragDepthRef = useRef(0);
  const onFilesUploadedRef = useRef(onFilesUploaded);
  onFilesUploadedRef.current = onFilesUploaded;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onWindowDragEnter = (ev: DragEvent) => {
      if (!hasDraggedFiles(ev.dataTransfer)) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.('.hi0-spirit-dock, .hi0-orb-dock, .hi0-act-fullscreen, .hi0-settings-modal')) return;
      setFileDropActive(true);
    };
    const onWindowDragEnd = () => {
      fileDragDepthRef.current = 0;
      setFileDropActive(false);
    };
    window.addEventListener('dragenter', onWindowDragEnter);
    window.addEventListener('dragend', onWindowDragEnd);
    window.addEventListener('drop', onWindowDragEnd);
    return () => {
      window.removeEventListener('dragenter', onWindowDragEnter);
      window.removeEventListener('dragend', onWindowDragEnd);
      window.removeEventListener('drop', onWindowDragEnd);
    };
  }, []);

  const handleStageDragEnter = useCallback((ev: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest?.('.hi0-spirit-dock, .hi0-orb-dock')) return;
    ev.preventDefault();
    ev.stopPropagation();
    fileDragDepthRef.current += 1;
    setFileDropActive(true);
  }, []);

  const handleStageDragOver = useCallback((ev: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest?.('.hi0-spirit-dock, .hi0-orb-dock')) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = 'copy';
    if (!fileDropActive) setFileDropActive(true);
  }, [fileDropActive]);

  const handleStageDragLeave = useCallback((ev: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest?.('.hi0-spirit-dock, .hi0-orb-dock')) return;
    ev.stopPropagation();
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (
      fileDragDepthRef.current === 0 ||
      !ev.relatedTarget ||
      !ev.currentTarget.contains(ev.relatedTarget as Node)
    ) {
      fileDragDepthRef.current = 0;
      setFileDropActive(false);
    }
  }, []);

  const handleStageDrop = useCallback((ev: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest?.('.hi0-spirit-dock, .hi0-orb-dock')) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.nativeEvent.stopPropagation();
    fileDragDepthRef.current = 0;
    setFileDropActive(false);
    const dropped = Array.from(ev.dataTransfer.files ?? []);
    if (dropped.length === 0) return;
    setUploadProgress({
      completed: 0,
      total: dropped.length,
      currentFile: dropped[0]?.name || 'upload',
    });
    void uploadSpaceFiles(dropped, {
      onProgress: (progress) => setUploadProgress(progress),
    })
      .then((summary) => {
        onFilesUploadedRef.current?.(summary);
      })
      .finally(() => {
        setUploadProgress(null);
      });
  }, []);
  const [stageAppleInst, setStageAppleInst] = useState<{
    phase: 'idle' | 'downloading' | 'verifying' | 'opened' | 'error';
    percent: number;
  } | null>(null);
  const isStageWslMissingCli =
    bootstrapIssue?.phase === 'need_container_cli' &&
    bootstrapIssue.runtimeEngine === 'wsl2';
  const stageWsl = useWslInstaller({
    enabled: isStageWslMissingCli,
    bootstrap: bootstrapIssue,
    onInstallDone: onRetryBootstrap,
    onInstallFailed: () => {
      if (bootstrapIssue?.containerDownloadUrl && onOpenExternalUrl) {
        onOpenExternalUrl(bootstrapIssue.containerDownloadUrl);
      }
    },
  });
  const stageRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const wlandRef = useRef<Wland | null>(null);
  const appsRef = useRef<readonly GuestAppInfo[]>(apps);
  const hiddenKeysRef = useRef<Set<string>>(new Set());
  const knownKeysRef = useRef<Set<string>>(new Set());
  const initializedKnownKeysRef = useRef(false);
  const pendingSnapsRef = useRef<Map<string, SnapSide>>(new Map());
  const lastFocusedRef = useRef<string | null>(null);
  const windowZMapRef = useRef<Map<string, number>>(new Map());
  const localZFallbackRef = useRef(100);
  const onWindowsChangeRef = useRef(onWindowsChange);
  const onWlandReadyRef = useRef(onWlandReady);
  const controlStateRef = useRef<ControlState>(controlState);
  const nativeFocusedRef = useRef(nativeFocused);
  const allocateWindowZRef = useRef(allocateWindowZ);
  const getTopWindowZRef = useRef(getTopWindowZ);
  const onWaylandWindowFocusRef = useRef(onWaylandWindowFocus);
  const onOpenContextMenuRef = useRef(onOpenContextMenu);
  onOpenContextMenuRef.current = onOpenContextMenu;

  const openWaylandWindowMenuRef = useRef<
    (key: string, anchor: { x: number; y: number }, triggerEl: HTMLElement | null) => void
  >(() => {});
  openWaylandWindowMenuRef.current = (key, anchor, triggerEl) => {
    const openMenu = onOpenContextMenuRef.current;
    const wl = wlandRef.current;
    const host = containerRef.current;
    const cs = controlStateRef.current;
    if (!openMenu || !wl || !host) return;
    if (cs === 'AGENT_CONTROL' || cs === 'AWAITING_HUMAN') return;

    const entry = wl.windows().find((w) => w.key === key);
    const viewWin = wl.view.windows().find((w) => w.key === key);
    if (!entry || !viewWin) return;

    const el = viewWin.element;
    const viewport = getStageViewport(host);
    const minContentTop = MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT;

    const currentRect = (): WindowRect => ({
      x: el.offsetLeft,
      y: el.offsetTop,
      width: Math.max(320, el.offsetWidth || 640),
      height: Math.max(220, el.offsetHeight || 440),
    });

    openMenu({
      x: anchor.x,
      y: anchor.y,
      triggerEl,
      ariaLabel: t('stage.window.actionsMenuAria'),
      items: buildWindowActionMenuItems({
        maximized: Boolean(entry.maximized || viewWin.maximized),
        fullscreen: Boolean(entry.fullscreen || viewWin.fullscreen),
        t: (k) => t(k as Parameters<typeof t>[0]),
        onSnap: (side) => {
          snapWindowByKey(wl, key, side, viewport, pendingSnapsRef.current);
        },
        onNudge: (dx, dy) => {
          const cur = wl.windows().find((w) => w.key === key);
          const vw = wl.view.windows().find((w) => w.key === key);
          if (!cur || !vw || cur.maximized || cur.fullscreen) return;
          cur.raise();
          const next = computeNudgedWindowRect(currentRect(), dx, dy, viewport, {
            minTop: minContentTop,
            minWidth: 320,
            minHeight: 220,
            bottomInset: 40,
          });
          vw.element.style.left = `${next.x}px`;
          vw.element.style.top = `${next.y}px`;
          wl.engine.setWindowPosition(vw.conn, vw.surface, next.x, next.y);
        },
        onResize: (dw, dh) => {
          const cur = wl.windows().find((w) => w.key === key);
          const vw = wl.view.windows().find((w) => w.key === key);
          if (!cur || !vw || cur.maximized || cur.fullscreen) return;
          cur.raise();
          const next = computeResizedWindowRect(currentRect(), dw, dh, viewport, {
            minTop: minContentTop,
            minWidth: 320,
            minHeight: 220,
            bottomInset: DOCK_CLEARANCE,
            sideInset: MAXIMIZE_SIDE_INSET,
          });
          wl.engine.requestResize(vw.conn, vw.surface, next.width, next.height);
        },
        onResizePreset: (preset) => {
          const cur = wl.windows().find((w) => w.key === key);
          const vw = wl.view.windows().find((w) => w.key === key);
          if (!cur || !vw || cur.maximized || cur.fullscreen) return;
          cur.raise();
          const curRect = currentRect();
          const next = computePresetWindowRect(curRect, preset, viewport, {
            minTop: minContentTop,
            minWidth: 320,
            minHeight: 220,
            bottomInset: DOCK_CLEARANCE,
            sideInset: MAXIMIZE_SIDE_INSET,
          });
          if (next.x !== curRect.x || next.y !== curRect.y) {
            vw.element.style.left = `${next.x}px`;
            vw.element.style.top = `${next.y}px`;
            wl.engine.setWindowPosition(vw.conn, vw.surface, next.x, next.y);
          }
          wl.engine.requestResize(vw.conn, vw.surface, next.width, next.height);
        },
        onToggleMaximize: () => {
          const cur = wl.windows().find((w) => w.key === key);
          if (!cur) return;
          hiddenKeysRef.current.delete(key);
          syncStageBounds(wl, el.parentElement);
          cur.setMaximized(!cur.maximized);
        },
        onMinimize: () => {
          const cur = wl.windows().find((w) => w.key === key);
          const vw = wl.view.windows().find((w) => w.key === key);
          hiddenKeysRef.current.add(key);
          if (lastFocusedRef.current === key) lastFocusedRef.current = null;
          if (vw) {
            vw.element.style.display = 'none';
            vw.element.dataset.minimized = 'true';
          }
          if (cur) {
            cur.setVisible(false);
            cur.minimize();
            if (cur.focused) wl.input.blur();
          }
        },
        onClose: () => {
          const cur = wl.windows().find((w) => w.key === key);
          cur?.close();
        },
      }),
    });
  };
  const windowReportTimerRef = useRef<number | null>(null);
  const lastReportedWindowsJsonRef = useRef<string>('');
  const onHostBrowserOpenReadyRef = useRef(onHostBrowserOpenReady);
  onHostBrowserOpenReadyRef.current = onHostBrowserOpenReady;
  const onBrowserCanvasSummaryChangeRef = useRef(onBrowserCanvasSummaryChange);
  onBrowserCanvasSummaryChangeRef.current = onBrowserCanvasSummaryChange;
  const [containerReady, setContainerReady] = useState(false);
  const [hostBrowserConnected, setHostBrowserConnected] = useState(false);

  useEffect(() => {
    if (containerRef.current) setContainerReady(true);
  }, []);

  appsRef.current = apps;
  onWindowsChangeRef.current = onWindowsChange;
  onWlandReadyRef.current = onWlandReady;
  controlStateRef.current = controlState;
  nativeFocusedRef.current = nativeFocused;
  allocateWindowZRef.current = allocateWindowZ;
  getTopWindowZRef.current = getTopWindowZ;
  onWaylandWindowFocusRef.current = onWaylandWindowFocus;

  useEffect(() => {
    if (
      bootstrapIssue?.phase !== 'need_container_cli' ||
      (stageAppleInst?.phase !== 'downloading' && stageAppleInst?.phase !== 'verifying')
    ) {
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const res = await hubFetch('/api/system/bootstrap/apple-container');
        if (res.ok && !cancelled) {
          const data = (await res.json()) as {
            ok?: boolean;
            installer?: {
              phase: 'idle' | 'downloading' | 'verifying' | 'opened' | 'error';
              percent: number;
            };
          };
          if (data.ok && data.installer) {
            setStageAppleInst(data.installer);
            if (data.installer.phase === 'downloading' || data.installer.phase === 'verifying') {
              timer = window.setTimeout(() => void poll(), 350);
            }
            return;
          }
        }
      } catch {
        // Ignore transient poll errors
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), 600);
      }
    };
    timer = window.setTimeout(() => void poll(), 250);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [bootstrapIssue?.phase, stageAppleInst?.phase]);

  const allocZ = (): number => {
    if (allocateWindowZRef.current) return allocateWindowZRef.current();
    localZFallbackRef.current = localZFallbackRef.current >= 3088 ? 102 : localZFallbackRef.current + 2;
    return localZFallbackRef.current;
  };
  const topZ = (): number => getTopWindowZRef.current?.() ?? localZFallbackRef.current;

  const raiseWindowKey = (
    key: string,
    el?: HTMLElement | null,
    notifyFocus = true,
  ): number => {
    const existing = windowZMapRef.current.get(key);
    let nextZ = existing;
    if (nextZ === undefined || nextZ !== topZ() || nativeFocusedRef.current) {
      nextZ = allocZ();
      windowZMapRef.current.set(key, nextZ);
    }
    if (el) {
      el.style.zIndex = String(nextZ);
    }
    if (notifyFocus && nativeFocusedRef.current) {
      nativeFocusedRef.current = false;
      onWaylandWindowFocusRef.current?.();
    } else if (notifyFocus) {
      onWaylandWindowFocusRef.current?.();
    }
    return nextZ;
  };

  const getOrAssignWindowKey = (key: string, notifyIfNew = false): number => {
    const existing = windowZMapRef.current.get(key);
    if (existing !== undefined) return existing;
    // If the user is actively focused inside a Hi0 native window (e.g. Activity / Settings)
    // and the Agent is NOT holding AGENT_CONTROL, keep newly mapped Wayland windows behind it
    // instead of stealing focus and popping over the user's active panel.
    const preserveNativeFocus =
      nativeFocusedRef.current && controlStateRef.current !== 'AGENT_CONTROL';
    const nextZ = preserveNativeFocus ? Math.max(100, topZ() - 2) : allocZ();
    windowZMapRef.current.set(key, nextZ);
    if (notifyIfNew && !preserveNativeFocus) {
      if (unifiedSpatialStageRef.current) {
        windowZMapRef.current.set(HOST_BROWSER_WINDOW_KEY, nextZ);
        browserZIndexRef.current = nextZ;
        setBrowserZIndex(nextZ);
      }
      nativeFocusedRef.current = false;
      onWaylandWindowFocusRef.current?.();
    }
    return nextZ;
  };

  const bindPointerRaise = (vw: ViewWindow) => {
    if (vw.element.dataset.hi0ZBound === '1') return;
    vw.element.dataset.hi0ZBound = '1';
    vw.element.addEventListener(
      'pointerdown',
      (ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.closest('.hi0-win-ghost--minimize, .hi0-win-ghost--close')) return;
        lastFocusedRef.current = vw.key;
        if (unifiedSpatialStageRef.current) {
          const nextZ = raiseWindowKey(HOST_BROWSER_WINDOW_KEY, null, true);
          browserZIndexRef.current = nextZ;
          setBrowserZIndex(nextZ);
          setBrowserFocused(true);
          browserFocusedRef.current = true;
          vw.element.style.zIndex = String(nextZ + 1);
        } else {
          setBrowserFocused(false);
          browserFocusedRef.current = false;
          raiseWindowKey(vw.key, vw.element, true);
        }
        if (ev.target === vw.element && controlStateRef.current !== 'AGENT_CONTROL') {
          wlandRef.current?.input.focus(vw.conn, vw.surface);
        }
      },
      true,
    );
  };

  const buildZCoordinator = (): WindowZCoordinator => ({
    windowZMap: windowZMapRef.current,
    nativeFocused: nativeFocusedRef.current,
    raiseKey: raiseWindowKey,
    getOrAssignKey: getOrAssignWindowKey,
    bindPointerRaise,
  });

  const [hasEverBeenReady, setHasEverBeenReady] = useState(waylandReady);
  const [awaitingResumeReady, setAwaitingResumeReady] = useState(
    () => vmLifecycleState === 'paused',
  );
  const [linkStatus, setLinkStatus] = useState<'connecting' | 'synced' | 'reconnecting' | 'error'>(
    'connecting',
  );
  const [takenOver, setTakenOver] = useState(false);
  const [reconnectTick, setReconnectTick] = useState(0);
  const retryCountRef = useRef(0);
  const [dragSnapZone, setDragSnapZone] = useState<DragSnapZone>(null);

  // Hi0 Host GPU Browser window state (single clean browser, zero container-Wayland tab reparenting)
  const browserViewportRef = useRef<HTMLDivElement | null>(null);
  const [apiBrowserTabs, setApiBrowserTabs] = useState<BrowserTabItem[]>([]);
  const [browserActiveTabId, setBrowserActiveTabId] = useState<string | null>(null);
  const [browserNavError, setBrowserNavError] = useState<string | null>(null);
  const [browserContextMenu, setBrowserContextMenu] = useState<BrowserContextMenuState | null>(null);
  const browserContextReqSeqRef = useRef(0);
  const closedBrowserUrlsRef = useRef<string[]>([]);
  const [showBrowserInstallGuide, setShowBrowserInstallGuide] = useState(false);
  const lastServerActiveTabIdRef = useRef<string | null>(null);
  const userPickedBrowserTabRef = useRef(false);
  const isAgentControlRef = useRef(false);
  const [browserMinimized, setBrowserMinimized] = useState<boolean>(() => {
    if (clientId !== 'mcp-console') return false;
    try {
      return sessionStorage.getItem('hi0.browser.minimized') === '1';
    } catch {
      return false;
    }
  });
  const [browserMaximized, setBrowserMaximized] = useState(false);
  const [browserFocused, setBrowserFocused] = useState(true);
  const [browserZIndex, setBrowserZIndex] = useState(100);
  const [browserPreferredLayout, setBrowserPreferredLayout] =
    useState<BrowserStageLayoutMode | null>(null);
  const spatialDeliverables = useSpatialDeliverables();
  const spatialDeliverable =
    spatialDeliverables.length > 0
      ? (spatialDeliverables[spatialDeliverables.length - 1] ?? null)
      : null;
  const hasSpatialDeliverable = spatialDeliverables.length > 0;
  const browserPreferredLayoutRef = useRef<BrowserStageLayoutMode | null>(browserPreferredLayout);
  browserPreferredLayoutRef.current = browserPreferredLayout;
  const hasSpatialDeliverableRef = useRef(hasSpatialDeliverable);
  hasSpatialDeliverableRef.current = hasSpatialDeliverable;
  const knownDeliverableIdsForRevealRef = useRef<Set<string>>(
    new Set(spatialDeliverables.map((item) => item.outputId)),
  );
  const [waylandWindowSummary, setWaylandWindowSummary] = useState<{
    count: number;
    titles: string[];
  }>({ count: 0, titles: [] });
  const unifiedSpatialStage = clientId !== 'mcp-console';
  const unifiedSpatialStageRef = useRef(unifiedSpatialStage);
  unifiedSpatialStageRef.current = unifiedSpatialStage;
  const [waylandSpatialCards, setWaylandSpatialCards] = useState<SpatialWaylandCardItem[]>([]);
  const waylandSpatialCardsRef = useRef<SpatialWaylandCardItem[]>([]);
  const [waylandSnapshots, setWaylandSnapshots] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const waylandSnapshotsRef = useRef<Map<string, string>>(new Map());
  const [focusedWaylandKey, setFocusedWaylandKey] = useState<string | null>(null);
  const focusedWaylandKeyRef = useRef<string | null>(null);
  focusedWaylandKeyRef.current = focusedWaylandKey;
  const knownWaylandKeysForFocusRef = useRef<Set<string>>(new Set());
  const waylandProjectionRef = useRef<WaylandCanvasProjection>({ mode: 'hidden' });
  const lastRequestedWaylandSizeRef = useRef<Map<string, string>>(new Map());
  const animatedWaylandKeysRef = useRef<Set<string>>(new Set());
  const userPositionedBrowserRef = useRef(false);
  const computeDefaultBrowserRect = (
    vw: number,
    vh: number,
    isMcpPane: boolean,
    multiTabOverview = false,
  ): BrowserRect => {
    const safeW = vw >= 200 ? vw : 1280;
    const safeH = vh >= 200 ? vh : 800;
    const pad = isMcpPane || safeW < 960 ? 16 : multiTabOverview ? 18 : 24;
    const top = MAXIMIZE_TOP_OFFSET;
    const bottomReserve = isMcpPane ? 86 : multiTabOverview ? 24 : DOCK_CLEARANCE;
    const availW = Math.max(320, safeW - pad * 2);
    const availH = Math.max(320, safeH - top - bottomReserve);
    const w = isMcpPane
      ? Math.min(1280, availW)
      : multiTabOverview
        ? Math.min(1760, Math.max(680, Math.min(availW, Math.round(safeW * 0.96))))
        : Math.min(1320, Math.max(680, Math.min(availW, Math.round(safeW * 0.91))));
    const h = isMcpPane
      ? availH
      : multiTabOverview
        ? Math.min(960, availH)
        : Math.min(740, availH);
    return {
      x: Math.max(pad, Math.round((safeW - w) / 2)),
      y: top,
      width: Math.min(w, availW),
      height: Math.min(h, availH),
    };
  };
  const [browserRect, setBrowserRect] = useState<BrowserRect>(() =>
    computeDefaultBrowserRect(
      typeof window !== 'undefined' ? window.innerWidth : 1280,
      typeof window !== 'undefined' ? window.innerHeight : 800,
      clientId === 'mcp-console',
    ),
  );

  const browserActiveTabIdRef = useRef(browserActiveTabId);
  const browserMinimizedRef = useRef(browserMinimized);
  const browserMaximizedRef = useRef(browserMaximized);
  const browserFocusedRef = useRef(browserFocused);
  const browserZIndexRef = useRef(browserZIndex);
  const browserRectRef = useRef(browserRect);
  const apiBrowserTabsRef = useRef(apiBrowserTabs);
  const showBrowserInstallGuideRef = useRef(showBrowserInstallGuide);
  const browserClosingIdsRef = useRef<Set<string>>(new Set());
  const browserClosingAllRef = useRef(false);
  const browserClosingAllTimerRef = useRef<number | null>(null);
  browserActiveTabIdRef.current = browserActiveTabId;
  browserMinimizedRef.current = browserMinimized;
  browserMaximizedRef.current = browserMaximized;
  browserFocusedRef.current = browserFocused;
  browserZIndexRef.current = browserZIndex;
  browserRectRef.current = browserRect;
  apiBrowserTabsRef.current = apiBrowserTabs;
  showBrowserInstallGuideRef.current = showBrowserInstallGuide;

  const clearBrowserClosingState = () => {
    browserClosingAllRef.current = false;
    if (browserClosingAllTimerRef.current !== null) {
      window.clearTimeout(browserClosingAllTimerRef.current);
      browserClosingAllTimerRef.current = null;
    }
  };

  const applyHostBrowserHandoffRef = useRef<
    (
      surface: HostBrowserActiveSurface,
      opts?: {
        changed?: boolean;
        visibleWaylandCount?: number;
        waylandWindowZIndices?: readonly number[];
        waylandActivatedInAgentControl?: boolean;
        fromSyncAllWindows?: boolean;
      },
    ) => void
  >(() => {});

  const applyHostBrowserTabs = (
    tabs: BrowserTabItem[],
    activeTabId: string | null,
    becameNonEmpty: boolean,
  ) => {
    setApiBrowserTabs(tabs);
    apiBrowserTabsRef.current = tabs;
    setBrowserActiveTabId(activeTabId);
    browserActiveTabIdRef.current = activeTabId;
    if (tabs.length === 0) {
      if (!showBrowserInstallGuideRef.current) {
        windowZMapRef.current.delete(HOST_BROWSER_WINDOW_KEY);
      }
    } else {
      preloadBrowserWindowChunks();
      if (becameNonEmpty) {
      if (showBrowserInstallGuideRef.current) {
        showBrowserInstallGuideRef.current = false;
        setShowBrowserInstallGuide(false);
      }
      setBrowserMinimized(false);
      browserMinimizedRef.current = false;
      try {
        sessionStorage.removeItem('hi0.browser.minimized');
      } catch {
        // Ignore
      }
      const currentSurface = hostBrowser.activeSurfaceRef.current;
      if (currentSurface === 'wayland' || currentSurface === 'host-browser') {
        applyHostBrowserHandoffRef.current(currentSurface, { changed: true });
      } else {
        const nextZ = raiseWindowKey(
          HOST_BROWSER_WINDOW_KEY,
          null,
          !nativeFocusedRef.current,
        );
        setBrowserZIndex(nextZ);
        browserZIndexRef.current = nextZ;
        if (!nativeFocusedRef.current) {
          setBrowserFocused(true);
          browserFocusedRef.current = true;
        }
      }
      }
    }
    requestAnimationFrame(() => publishCurrent());
  };

  const refreshBrowserTabsRef = useRef<() => Promise<void>>(async () => {});
  const hostBrowser = useHostBrowserController({
    clientId,
    hasVisibleBrowserWindow: apiBrowserTabs.length > 0 && !browserMinimized,
    isClosingAll: () => browserClosingAllRef.current,
    onClearClosingState: clearBrowserClosingState,
    closingIdsRef: browserClosingIdsRef,
    apiTabsRef: apiBrowserTabsRef,
    activeTabIdRef: browserActiveTabIdRef,
    lastServerActiveTabIdRef,
    userPickedTabRef: userPickedBrowserTabRef,
    onTabsSynced: applyHostBrowserTabs,
    onActiveSurfaceChange: (surface, meta) => {
      applyHostBrowserHandoffRef.current(surface, { changed: meta.changed });
    },
    onRefreshTabs: () => refreshBrowserTabsRef.current(),
  });

  applyHostBrowserHandoffRef.current = (surface, opts) => {
    if (!hostBrowser.isHostBrowserModeRef.current || apiBrowserTabsRef.current.length === 0) {
      return;
    }
    const isAgent = isAgentControlRef.current;
    let visibleWaylandCount = opts?.visibleWaylandCount;
    let waylandWindowZIndices = opts?.waylandWindowZIndices;
    if (visibleWaylandCount === undefined || waylandWindowZIndices === undefined) {
      const wl = wlandRef.current;
      const visibleStandalone = (wl?.windows() ?? []).filter(
        (w) => !w.minimized && !hiddenKeysRef.current.has(w.key),
      );
      visibleWaylandCount = visibleStandalone.length;
      waylandWindowZIndices = visibleStandalone.map((w) =>
        windowZMapRef.current.get(w.key) ?? 100,
      );
    }

    // Allow delayed cold-launch Wayland handoff once the first Wayland window finishes mapping
    // while `activeSurface === 'wayland'` and the browser still holds foreground focus.
    const coldWaylandMappedWhileActive =
      surface === 'wayland' &&
      visibleWaylandCount > 0 &&
      (browserFocusedRef.current || !browserMinimizedRef.current);
    if (
      !isAgent &&
      !opts?.changed &&
      !opts?.waylandActivatedInAgentControl &&
      !coldWaylandMappedWhileActive
    ) {
      return;
    }

    const decision = resolveHostBrowserSurfaceHandoff({
      isHostBrowserMode: hostBrowser.isHostBrowserModeRef.current,
      hasBrowserTabs: apiBrowserTabsRef.current.length > 0,
      activeSurface: surface,
      isAgentControl: isAgent,
      visibleWaylandCount,
      waylandWindowZIndices,
      currentBrowserZ: browserZIndexRef.current,
      currentBrowserFocused: browserFocusedRef.current,
      currentBrowserMinimized: browserMinimizedRef.current,
      currentBrowserYielded: false,
      waylandWindowActivatedInAgentControl: opts?.waylandActivatedInAgentControl,
    });

    if (decision.action === 'none') return;

    let changedAny = false;
    if (decision.action === 'lower' || decision.action === 'yield') {
      if (unifiedSpatialStageRef.current) {
        if (browserFocusedRef.current !== decision.nextFocused) {
          browserFocusedRef.current = decision.nextFocused;
          setBrowserFocused(decision.nextFocused);
          changedAny = true;
        }
      } else {
        const inFullscreenOverview =
          !showBrowserInstallGuideRef.current &&
          resolveEffectiveBrowserLayoutMode(
            apiBrowserTabsRef.current.length,
            browserPreferredLayoutRef.current,
            hasSpatialDeliverableRef.current,
          ) === 'overview';
        // Fullscreen 100vw×100vh Spatial Overview acts like Mission Control / Niri Overview:
        // when a Wayland desktop app takes focus, stash the fullscreen tiled overlay cleanly so
        // Wayland windows float over the real desktop wallpaper instead of a 4-card Chrome wall.
        if (inFullscreenOverview && !browserMinimizedRef.current) {
          browserMinimizedRef.current = true;
          setBrowserMinimized(true);
          try {
            sessionStorage.setItem('hi0.browser.minimized', '1');
          } catch {
            // Ignore
          }
          changedAny = true;
        }
        if (browserFocusedRef.current !== decision.nextFocused) {
          browserFocusedRef.current = decision.nextFocused;
          setBrowserFocused(decision.nextFocused);
          changedAny = true;
        }
        if (
          decision.loweredZIndex !== undefined &&
          browserZIndexRef.current > decision.loweredZIndex
        ) {
          windowZMapRef.current.set(HOST_BROWSER_WINDOW_KEY, decision.loweredZIndex);
          browserZIndexRef.current = decision.loweredZIndex;
          setBrowserZIndex(decision.loweredZIndex);
          changedAny = true;
        }
      }
    } else if (decision.action === 'raise') {
      if (!decision.nextMinimized && browserMinimizedRef.current) {
        browserMinimizedRef.current = false;
        setBrowserMinimized(false);
        try {
          sessionStorage.removeItem('hi0.browser.minimized');
        } catch {
          // Ignore
        }
        changedAny = true;
      }
      const maxWaylandZ =
        waylandWindowZIndices.length > 0 ? Math.max(...waylandWindowZIndices) : 0;
      const currentAssignedZ = windowZMapRef.current.get(HOST_BROWSER_WINDOW_KEY);
      const needsRaise =
        currentAssignedZ === undefined ||
        browserZIndexRef.current <= maxWaylandZ ||
        currentAssignedZ !== topZ();
      if (needsRaise) {
        const nextZ = raiseWindowKey(
          HOST_BROWSER_WINDOW_KEY,
          null,
          !nativeFocusedRef.current,
        );
        browserZIndexRef.current = nextZ;
        setBrowserZIndex(nextZ);
        changedAny = true;
      }
      const nextFocused = decision.nextFocused && !nativeFocusedRef.current;
      if (browserFocusedRef.current !== nextFocused) {
        browserFocusedRef.current = nextFocused;
        setBrowserFocused(nextFocused);
        changedAny = true;
      }
      if (nextFocused) {
        wlandRef.current?.input.blur();
      }
    }

    if (changedAny && !opts?.fromSyncAllWindows) {
      requestAnimationFrame(() => publishCurrent());
    }
  };

  refreshBrowserTabsRef.current = async () => {
    if (browserClosingAllRef.current) return;
    try {
      const res = await hubFetch('/api/browser/tabs', { cache: 'no-store' });
      if (res.status === 401) {
        requestMcpViewerTokenRefresh();
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        backend?: string;
        activeTabId?: string | null;
        tabs?: BrowserTabItem[];
      };
      if (data.backend === 'host-cdp') {
        hostBrowser.markHostBrowserMode();
        if (browserMinimizedRef.current) {
          setBrowserMinimized(false);
          browserMinimizedRef.current = false;
          try {
            sessionStorage.removeItem('hi0.browser.minimized');
          } catch {
            // Ignore
          }
        }
      }
      if (browserClosingAllRef.current) return;
      if (data.ok !== false && Array.isArray(data.tabs)) {
        const hadTabs = apiBrowserTabsRef.current.length > 0;
        const reconciled = reconcileHostBrowserTabs(
          data.tabs,
          browserClosingIdsRef.current,
          browserActiveTabIdRef.current,
          data.activeTabId,
          lastServerActiveTabIdRef.current,
          userPickedBrowserTabRef.current,
        );
        lastServerActiveTabIdRef.current = reconciled.nextLastServerActiveTabId;
        applyHostBrowserTabs(reconciled.tabs, reconciled.activeTabId, !hadTabs && reconciled.tabs.length > 0);
      }
    } catch {
      // Ignore transient poll errors
    }
  };

  const focusActiveBrowserSurface = () => {
    const nextZ = raiseWindowKey(HOST_BROWSER_WINDOW_KEY, null, true);
    setBrowserZIndex(nextZ);
    browserZIndexRef.current = nextZ;
    setBrowserFocused(true);
    browserFocusedRef.current = true;
    wlandRef.current?.input.blur();
    if (unifiedSpatialStageRef.current) {
      applyWaylandCanvasProjection(waylandProjectionRef.current);
    }
  };

  const restoreHostBrowser = (preferOverview = false) => {
    setBrowserMinimized(false);
    browserMinimizedRef.current = false;
    try {
      sessionStorage.removeItem('hi0.browser.minimized');
    } catch {
      // Ignore
    }
    if (unifiedSpatialStageRef.current) {
      setFocusedWaylandKey(null);
      focusedWaylandKeyRef.current = null;
      if (preferOverview) {
        setBrowserPreferredLayout('overview');
      } else {
        setBrowserPreferredLayout('single');
      }
    } else if (preferOverview && apiBrowserTabsRef.current.length >= 2) {
      setBrowserPreferredLayout('overview');
    }
    focusActiveBrowserSurface();
    requestAnimationFrame(() => publishCurrent());
  };

  const captureWaylandSnapshots = () => {
    const wl = wlandRef.current;
    if (!wl || typeof document === 'undefined') return;
    let changed = false;
    const next = new Map(waylandSnapshotsRef.current);
    const liveKeys = new Set<string>();
    for (const vw of wl.view.windows()) {
      liveKeys.add(vw.key);
      try {
        const pixels = wl.view.readPixels(vw.conn, vw.surface);
        const srcCanvas = vw.element.querySelector('canvas');
        if (!srcCanvas || srcCanvas.width <= 0 || srcCanvas.height <= 0) continue;
        const targetW = Math.min(560, srcCanvas.width);
        const targetH = Math.max(1, Math.round((targetW * srcCanvas.height) / srcCanvas.width));
        const off = document.createElement('canvas');
        off.width = targetW;
        off.height = targetH;
        const ctx2d = off.getContext('2d');
        if (!ctx2d) continue;
        ctx2d.drawImage(srcCanvas, 0, 0, targetW, targetH);

        if (pixels && pixels.width > 0 && pixels.height > 0) {
          const probe = ctx2d.getImageData(
            0,
            0,
            Math.min(8, targetW),
            Math.min(8, targetH),
          ).data;
          let anyOpaque = false;
          for (let i = 3; i < probe.length; i += 4) {
            if (probe[i]! > 0) {
              anyOpaque = true;
              break;
            }
          }
          if (!anyOpaque) {
            const full = document.createElement('canvas');
            full.width = pixels.width;
            full.height = pixels.height;
            const fctx = full.getContext('2d');
            if (fctx) {
              const flipped = new Uint8ClampedArray(pixels.width * pixels.height * 4);
              const rowBytes = pixels.width * 4;
              for (let y = 0; y < pixels.height; y++) {
                const srcOff = (pixels.height - 1 - y) * rowBytes;
                flipped.set(pixels.data.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
              }
              for (let i = 3; i < flipped.length; i += 4) {
                if (flipped[i] === 0) flipped[i] = 255;
              }
              fctx.putImageData(new ImageData(flipped, pixels.width, pixels.height), 0, 0);
              ctx2d.clearRect(0, 0, targetW, targetH);
              ctx2d.drawImage(full, 0, 0, targetW, targetH);
            }
          }
        }

        const dataUrl = off.toDataURL('image/webp', 0.86);
        if (dataUrl && next.get(vw.key) !== dataUrl) {
          next.set(vw.key, dataUrl);
          changed = true;
        }
      } catch {
        // Ignore readback failures
      }
    }
    for (const key of Array.from(next.keys())) {
      if (!liveKeys.has(key)) {
        next.delete(key);
        changed = true;
      }
    }
    if (changed) {
      waylandSnapshotsRef.current = next;
      setWaylandSnapshots(new Map(next));
    }
  };

  const parkStageToDesktop = () => {
    captureWaylandSnapshots();
    setBrowserMinimized(true);
    browserMinimizedRef.current = true;
    try {
      sessionStorage.setItem('hi0.browser.minimized', '1');
    } catch {
      // Ignore
    }
    setBrowserFocused(false);
    browserFocusedRef.current = false;
    wlandRef.current?.input.blur();
    if (unifiedSpatialStageRef.current) {
      applyWaylandCanvasProjection(waylandProjectionRef.current);
    }
    requestAnimationFrame(() => publishCurrent());
  };

  const minimizeHostBrowser = () => {
    parkStageToDesktop();
  };

  const switchToWaylandDesktop = () => {
    if (unifiedSpatialStageRef.current) {
      const targetCard = waylandSpatialCardsRef.current[0];
      if (targetCard) {
        setBrowserMinimized(false);
        browserMinimizedRef.current = false;
        setFocusedWaylandKey(targetCard.key);
        focusedWaylandKeyRef.current = targetCard.key;
        setBrowserPreferredLayout('single');
        const wlNow = wlandRef.current;
        wlNow?.windows().find((w) => w.key === targetCard.key)?.raise();
        requestAnimationFrame(() => publishCurrent());
      }
      return;
    }
    const inFullscreenOverview =
      !showBrowserInstallGuideRef.current &&
      resolveEffectiveBrowserLayoutMode(
        apiBrowserTabsRef.current.length,
        browserPreferredLayoutRef.current,
        hasSpatialDeliverableRef.current,
      ) === 'overview';
    if (inFullscreenOverview && !browserMinimizedRef.current) {
      setBrowserMinimized(true);
      browserMinimizedRef.current = true;
      try {
        sessionStorage.setItem('hi0.browser.minimized', '1');
      } catch {
        // Ignore
      }
    }
    setBrowserFocused(false);
    browserFocusedRef.current = false;
    const wl = wlandRef.current;
    if (wl) {
      const candidates = wl.windows().filter((w) => !isInternalWaylandUtilitySurface(w));
      const target =
        candidates.find((w) => !w.minimized && !hiddenKeysRef.current.has(w.key) && w.focused) ??
        candidates.find((w) => !w.minimized && !hiddenKeysRef.current.has(w.key)) ??
        candidates[0];
      if (target) {
        hiddenKeysRef.current.delete(target.key);
        target.setVisible(true);
        if (target.minimized) target.restore();
        target.raise();
        const vw = wl.view.windows().find((v) => v.key === target.key);
        raiseWindowKey(target.key, vw?.element ?? null, true);
      }
    }
    requestAnimationFrame(() => publishCurrent());
  };

  const closeHostBrowser = () => {
    if (showBrowserInstallGuideRef.current && apiBrowserTabsRef.current.length === 0) {
      showBrowserInstallGuideRef.current = false;
      setShowBrowserInstallGuide(false);
      setBrowserMinimized(false);
      browserMinimizedRef.current = false;
      setBrowserFocused(false);
      browserFocusedRef.current = false;
      windowZMapRef.current.delete(HOST_BROWSER_WINDOW_KEY);
      requestAnimationFrame(() => publishCurrent());
      return;
    }

    browserClosingAllRef.current = true;
    if (browserClosingAllTimerRef.current !== null) {
      window.clearTimeout(browserClosingAllTimerRef.current);
    }
    browserClosingAllTimerRef.current = window.setTimeout(() => {
      browserClosingAllRef.current = false;
      browserClosingAllTimerRef.current = null;
      browserClosingIdsRef.current.clear();
      publishCurrent();
    }, 6000);

    for (const tab of apiBrowserTabsRef.current) {
      browserClosingIdsRef.current.add(tab.id);
    }
    const keepParkedForRemainingStageItems =
      unifiedSpatialStageRef.current &&
      browserMinimizedRef.current &&
      (waylandSpatialCardsRef.current.length > 0 || hasSpatialDeliverableRef.current);
    if (!keepParkedForRemainingStageItems) {
      try {
        sessionStorage.removeItem('hi0.browser.minimized');
      } catch {
        // Ignore
      }
    }
    showBrowserInstallGuideRef.current = false;
    setShowBrowserInstallGuide(false);
    setBrowserNavError(null);
    setApiBrowserTabs([]);
    apiBrowserTabsRef.current = [];
    setBrowserActiveTabId(null);
    setBrowserMinimized(keepParkedForRemainingStageItems);
    setBrowserFocused(false);
    browserFocusedRef.current = false;
    browserMinimizedRef.current = keepParkedForRemainingStageItems;
    browserActiveTabIdRef.current = null;
    windowZMapRef.current.delete(HOST_BROWSER_WINDOW_KEY);
    requestAnimationFrame(() => publishCurrent());

    void hubFetch('/api/browser/close-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
      .catch(() => null)
      .finally(() => {
        window.setTimeout(() => {
          clearBrowserClosingState();
          browserClosingIdsRef.current.clear();
          publishCurrent();
        }, 220);
      });
  };

  const handleWaylandStageSync: WaylandStageSyncCallback = (info) => {
    if (!hostBrowser.isHostBrowserModeRef.current) return;
    applyHostBrowserHandoffRef.current(hostBrowser.activeSurfaceRef.current, {
      visibleWaylandCount: info.visibleWaylandCount,
      waylandWindowZIndices: info.waylandWindowZIndices,
      waylandActivatedInAgentControl: info.waylandActivatedInAgentControl,
      fromSyncAllWindows: true,
    });
  };

  const reportWindowsToHub = (list: WindowEntry[]) => {
    if (windowReportTimerRef.current !== null) {
      window.clearTimeout(windowReportTimerRef.current);
    }
    windowReportTimerRef.current = window.setTimeout(() => {
      windowReportTimerRef.current = null;
      const wl = wlandRef.current;
      const viewByKey = new Map((wl?.view.windows() ?? []).map((vw) => [vw.key, vw]));
      const payload = list.map((w) => {
        const el = viewByKey.get(w.key)?.element;
        const isHostEntry = w.key === HOST_BROWSER_WINDOW_KEY && !el;
        const bRect = browserRectRef.current;
        return {
          key: w.key,
          appId: w.appId,
          title: w.title,
          focused: w.focused,
          minimized: w.minimized,
          maximized: w.maximized,
          fullscreen: w.fullscreen,
          pinned: false,
          x: isHostEntry ? bRect.x : (el?.offsetLeft ?? 0),
          y: isHostEntry ? bRect.y : (el?.offsetTop ?? 0),
          width: isHostEntry ? bRect.width : (el?.offsetWidth ?? 0),
          height: isHostEntry ? bRect.height : (el?.offsetHeight ?? 0),
        };
      });
      const serialized = JSON.stringify({ windows: payload });
      if (serialized === lastReportedWindowsJsonRef.current) {
        return;
      }
      lastReportedWindowsJsonRef.current = serialized;
      void hubFetch('/api/windows/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: serialized,
      }).catch(() => {
        lastReportedWindowsJsonRef.current = '';
      });
    }, 120);
  };

  const setDragSnapStable = useRef((zone: DragSnapZone) => {
    setDragSnapZone(zone);
  }).current;

  const applyWaylandCanvasProjection = (proj: WaylandCanvasProjection) => {
    waylandProjectionRef.current = proj;
    if (!unifiedSpatialStageRef.current) return;
    const wl = wlandRef.current;
    if (!wl) return;
    const viewWins = wl.view.windows();
    const requestSizeIfChanged = (vw: ViewWindow, targetW: number, targetH: number) => {
      const w = Math.max(240, Math.round(targetW));
      const h = Math.max(160, Math.round(targetH));
      const sig = `${w}x${h}`;
      if (lastRequestedWaylandSizeRef.current.get(vw.key) === sig) return;
      lastRequestedWaylandSizeRef.current.set(vw.key, sig);
      wl.engine.requestResize(vw.conn, vw.surface, w, h);
    };

    // Pair every projected Wayland canvas strictly at browserZIndex + 1 (within the 2-slot band
    // allocated by allocateWindowZ), so guest frames + canvases never tear across SystemWindows.
    const overlayZ = browserZIndexRef.current + 1;
    const hideAllProjected = proj.mode === 'hidden' || browserMinimizedRef.current;
    for (const vw of viewWins) {
      vw.element.dataset.spatialCard = 'true';
      if (hideAllProjected) {
        vw.element.dataset.spatialOverview = 'true';
        vw.element.dataset.spatialNeighbor = 'false';
        vw.element.dataset.spatialAnimating = 'false';
        vw.element.style.display = 'none';
        vw.element.style.pointerEvents = 'none';
        continue;
      }

      const slot = proj.placements.get(vw.key);
      if (!slot) {
        vw.element.dataset.spatialOverview = 'true';
        vw.element.dataset.spatialNeighbor = 'false';
        vw.element.dataset.spatialAnimating = 'false';
        vw.element.style.display = 'none';
        vw.element.style.pointerEvents = 'none';
        continue;
      }

      const isInteractive = slot.interactive && !isAgentControlRef.current;
      vw.element.dataset.spatialOverview = isInteractive ? 'false' : 'true';
      vw.element.dataset.spatialNeighbor = slot.stripNeighbor ? 'true' : 'false';
      vw.element.dataset.spatialPanning = proj.panning ? 'true' : 'false';
      vw.element.style.display = '';
      vw.element.style.zIndex = String(overlayZ);
      vw.element.style.pointerEvents = isInteractive ? 'auto' : 'none';
      vw.element.style.left = '0px';
      vw.element.style.top = '0px';
      vw.element.style.transformOrigin = '0 0';
      vw.element.style.setProperty('--hi0-spatial-slot-w', `${slot.bodyWidth}px`);
      vw.element.style.setProperty('--hi0-spatial-slot-h', `${slot.bodyHeight}px`);

      if (Math.abs(slot.scale - 1) < 0.01 || !lastRequestedWaylandSizeRef.current.has(vw.key)) {
        requestSizeIfChanged(vw, slot.bodyWidth, slot.bodyHeight);
      }
      if (isInteractive) {
        wl.engine.setWindowPosition(
          vw.conn,
          vw.surface,
          Math.round(slot.screenX),
          Math.round(slot.screenY),
        );
      }

      const targetTransform = `translate3d(${slot.screenX.toFixed(2)}px, ${slot.screenY.toFixed(2)}px, 0) scale(${slot.scale.toFixed(5)}, ${slot.scale.toFixed(5)})`;

      if (!animatedWaylandKeysRef.current.has(vw.key)) {
        animatedWaylandKeysRef.current.add(vw.key);
        if (
          slot.enterFromScreenX !== undefined &&
          slot.enterFromScreenY !== undefined &&
          !proj.panning
        ) {
          vw.element.dataset.spatialAnimating = 'false';
          vw.element.style.transform = `translate3d(${slot.enterFromScreenX.toFixed(2)}px, ${slot.enterFromScreenY.toFixed(2)}px, 0) scale(${slot.scale.toFixed(5)}, ${slot.scale.toFixed(5)})`;
          requestAnimationFrame(() => {
            vw.element.dataset.spatialAnimating = 'true';
            vw.element.style.transform = targetTransform;
          });
        } else {
          vw.element.dataset.spatialAnimating = 'false';
          vw.element.style.transform = targetTransform;
          requestAnimationFrame(() => {
            vw.element.dataset.spatialAnimating = 'true';
          });
        }
      } else {
        vw.element.dataset.spatialAnimating = 'true';
        vw.element.style.transform = targetTransform;
      }
    }
  };

  const withHostBrowserWindowEntry = (entries: WindowEntry[]): WindowEntry[] => {
    const hasTabs = hostBrowser.isHostBrowserModeRef.current && apiBrowserTabsRef.current.length > 0;
    const hasGuide = showBrowserInstallGuideRef.current && !hostBrowser.isHostBrowserModeRef.current;
    if (!hasTabs && !hasGuide) {
      return entries;
    }
    if (entries.some((e) => e.key === HOST_BROWSER_WINDOW_KEY)) {
      return entries;
    }
    const activeTab =
      apiBrowserTabsRef.current.find((tab) => tab.id === browserActiveTabIdRef.current) ??
      apiBrowserTabsRef.current[0];
    const hidden = browserMinimizedRef.current;
    const isBrowserSpotlightFocused = unifiedSpatialStageRef.current
      ? !hidden &&
        !nativeFocusedRef.current &&
        focusedWaylandKeyRef.current === null &&
        resolveEffectiveBrowserLayoutMode(
          apiBrowserTabsRef.current.length,
          browserPreferredLayoutRef.current,
          hasSpatialDeliverableRef.current,
          waylandSpatialCardsRef.current.length,
        ) === 'single'
      : !hidden && browserFocusedRef.current && !nativeFocusedRef.current;
    return [
      ...entries,
      createHostBrowserWindowEntry({
        key: HOST_BROWSER_WINDOW_KEY,
        title: activeTab?.title || t('catalog.app.browser'),
        focused: isBrowserSpotlightFocused,
        maximized: browserMaximizedRef.current,
        minimized: hidden,
        onRestore: () => restoreHostBrowser(),
        onMinimize: () => minimizeHostBrowser(),
        onClose: () => closeHostBrowser(),
        onSetMaximized: (maximized) => setBrowserMaximized(maximized),
      }),
    ];
  };

  const syncWaylandSummaryFromList = (list: readonly WindowEntry[]) => {
    const waylandWins = list.filter((w) => w.key !== HOST_BROWSER_WINDOW_KEY);
    if (
      !unifiedSpatialStageRef.current &&
      !browserMinimizedRef.current &&
      !showBrowserInstallGuideRef.current &&
      waylandWins.some((w) => !w.minimized && w.focused) &&
      !browserFocusedRef.current &&
      resolveEffectiveBrowserLayoutMode(
        apiBrowserTabsRef.current.length,
        browserPreferredLayoutRef.current,
        hasSpatialDeliverableRef.current,
      ) === 'overview'
    ) {
      browserMinimizedRef.current = true;
      setBrowserMinimized(true);
    }

    if (unifiedSpatialStageRef.current) {
      const visibleWayland = waylandWins.filter((w) => !w.minimized);
      const nextCards: SpatialWaylandCardItem[] = visibleWayland.map((w) => {
        const badge = resolveWindowAppBadge(w.appId, appsRef.current, w.title);
        const matchedApp =
          appsRef.current.find((a) => findMatchingWindows([w], a).length > 0) ?? null;
        return {
          key: w.key,
          cardId: makeSpatialWaylandCardId(w.key),
          appId: matchedApp?.id || w.appId || 'desktop',
          title: (badge.label || w.title || w.appId || 'Application').trim(),
          app: matchedApp,
          bodyWidth: 1040,
          bodyHeight: 660,
        };
      });

      const prevKnown = knownWaylandKeysForFocusRef.current;
      let newestKey: string | null = null;
      for (const c of nextCards) {
        if (!prevKnown.has(c.key)) {
          newestKey = c.key;
        }
      }
      knownWaylandKeysForFocusRef.current = new Set(nextCards.map((c) => c.key));
      for (const k of Array.from(lastRequestedWaylandSizeRef.current.keys())) {
        if (!knownWaylandKeysForFocusRef.current.has(k)) {
          lastRequestedWaylandSizeRef.current.delete(k);
        }
      }
      for (const k of Array.from(animatedWaylandKeysRef.current)) {
        if (!knownWaylandKeysForFocusRef.current.has(k)) {
          animatedWaylandKeysRef.current.delete(k);
        }
      }

      const prevCards = waylandSpatialCardsRef.current;
      const cardsChanged =
        prevCards.length !== nextCards.length ||
        prevCards.some(
          (item, idx) =>
            item.key !== nextCards[idx]?.key ||
            item.title !== nextCards[idx]?.title ||
            item.appId !== nextCards[idx]?.appId,
        );
      if (cardsChanged) {
        waylandSpatialCardsRef.current = nextCards;
        setWaylandSpatialCards(nextCards);
      }

      if (newestKey && !isAgentControlRef.current) {
        setBrowserMinimized(false);
        browserMinimizedRef.current = false;
        focusedWaylandKeyRef.current = newestKey;
        setFocusedWaylandKey(newestKey);
        browserPreferredLayoutRef.current = 'single';
        setBrowserPreferredLayout('single');
      } else if (
        focusedWaylandKeyRef.current &&
        !nextCards.some((c) => c.key === focusedWaylandKeyRef.current)
      ) {
        const fallbackWayland =
          apiBrowserTabsRef.current.length === 0 ? (nextCards[nextCards.length - 1] ?? null) : null;
        focusedWaylandKeyRef.current = fallbackWayland ? fallbackWayland.key : null;
        setFocusedWaylandKey(focusedWaylandKeyRef.current);
      }
    }

    const nextTitles = waylandWins
      .map((w) => {
        const badge = resolveWindowAppBadge(w.appId, appsRef.current, w.title);
        return (badge.label || w.title || w.appId || '').trim();
      })
      .filter(Boolean)
      .slice(0, 4);
    setWaylandWindowSummary((prev) => {
      if (
        prev.count === waylandWins.length &&
        prev.titles.length === nextTitles.length &&
        prev.titles.every((item, idx) => item === nextTitles[idx])
      ) {
        return prev;
      }
      return { count: waylandWins.length, titles: nextTitles };
    });
  };

  const decorateUnifiedSpatialEntries = (rawList: WindowEntry[]): WindowEntry[] => {
    if (!unifiedSpatialStageRef.current) return rawList;
    const isSingleMode =
      resolveEffectiveBrowserLayoutMode(
        apiBrowserTabsRef.current.length,
        browserPreferredLayoutRef.current,
        hasSpatialDeliverableRef.current,
        waylandSpatialCardsRef.current.length,
      ) === 'single';
    return rawList.map((entry) => {
      if (entry.key === HOST_BROWSER_WINDOW_KEY) return entry;
      const isParked = browserMinimizedRef.current;
      const isFocused =
        !isParked &&
        !entry.minimized &&
        !nativeFocusedRef.current &&
        isSingleMode &&
        focusedWaylandKeyRef.current === entry.key;
      return {
        ...entry,
        minimized: entry.minimized || isParked,
        focused: isFocused,
        raise() {
          hiddenKeysRef.current.delete(entry.key);
          setBrowserMinimized(false);
          browserMinimizedRef.current = false;
          try {
            sessionStorage.removeItem('hi0.browser.minimized');
          } catch {
            // Ignore
          }
          focusedWaylandKeyRef.current = entry.key;
          setFocusedWaylandKey(entry.key);
          browserPreferredLayoutRef.current = 'single';
          setBrowserPreferredLayout('single');
          const wlNow = wlandRef.current;
          const live = wlNow?.windows().find((w) => w.key === entry.key);
          if (live) {
            live.setVisible(true);
            if (live.minimized) live.restore();
            live.raise();
          }
          requestAnimationFrame(() => publishCurrent());
        },
        restore() {
          this.raise();
        },
        minimize() {
          parkStageToDesktop();
        },
      };
    });
  };

  const publishCurrent = () => {
    const wl = wlandRef.current;
    if (!wl) {
      const list = decorateUnifiedSpatialEntries(withHostBrowserWindowEntry([]));
      syncWaylandSummaryFromList(list);
      setLiveSurfaceCount(list.length);
      onWindowsChangeRef.current?.(list, { webgl: 0, canvas2d: 0 });
      reportWindowsToHub(list);
      return;
    }
    const rawSync = syncAllWindows(
      wl,
      appsRef.current,
      controlStateRef.current,
      hiddenKeysRef.current,
      knownKeysRef.current,
      initializedKnownKeysRef,
      lastFocusedRef,
      pendingSnapsRef.current,
      containerRef.current,
      publishCurrent,
      setDragSnapStable,
      buildZCoordinator(),
      handleWaylandStageSync,
      openWaylandWindowMenuRef.current,
      unifiedSpatialStageRef.current,
    );
    syncWaylandSummaryFromList(rawSync);
    const list = decorateUnifiedSpatialEntries(withHostBrowserWindowEntry(rawSync));
    if (unifiedSpatialStageRef.current) {
      applyWaylandCanvasProjection(waylandProjectionRef.current);
    }
    setLiveSurfaceCount(list.length);
    onWindowsChangeRef.current?.(list, wl.view.stats);
    reportWindowsToHub(list);
  };

  useEffect(() => {
    nativeFocusedRef.current = nativeFocused;
    if (nativeFocused) {
      setBrowserFocused(false);
    }
    publishCurrent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeFocused]);

  useEffect(() => {
    if (waylandReady) {
      setHasEverBeenReady(true);
    }
  }, [waylandReady]);

  useEffect(() => {
    if (vmLifecycleState === 'paused') {
      setAwaitingResumeReady(true);
    } else if (waylandReady) {
      setAwaitingResumeReady(false);
    }
  }, [vmLifecycleState, waylandReady]);

  useEffect(() => {
    publishCurrent();
  }, [apps, controlState, locale]);

  const isAgentControl = controlState === 'AGENT_CONTROL';
  const isAgentStage = controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN';
  isAgentControlRef.current = isAgentControl;
  const wasAgentStageRef = useRef(false);
  const [liveSurfaceCount, setLiveSurfaceCount] = useState(0);
  const [agentWindowGeoms, setAgentWindowGeoms] = useState<Record<string, AgentWindowGeometry>>({});
  const agentGeomFetchedKeyRef = useRef<string | null>(null);
  const [stageViewport, setStageViewport] = useState<ViewportSize>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  useEffect(() => {
    const updateSize = () => {
      const next = getStageViewport(stageRef.current);
      setStageViewport((prev) => resolveNextViewportSize(prev, next));
    };
    const resizeCoalescer = createRafCoalescer<void>(() => {
      updateSize();
    });
    const scheduleUpdateSize = () => {
      resizeCoalescer.schedule(undefined);
    };
    updateSize();
    window.addEventListener('resize', scheduleUpdateSize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && stageRef.current) {
      ro = new ResizeObserver(scheduleUpdateSize);
      ro.observe(stageRef.current);
    }
    return () => {
      resizeCoalescer.cancel();
      window.removeEventListener('resize', scheduleUpdateSize);
      ro?.disconnect();
    };
  }, []);

  // Keep Unified Spatial Spotlight card (or MCP browser window) comfortably centered inside
  // the unobstructed stage work area (clearing Top Dynamic Island & Spirit Orb).
  useEffect(() => {
    const vw = stageViewport.width;
    const vh = stageViewport.height;
    if (vw < 320 || vh < 260) return;

    if (unifiedSpatialStage) {
      const obsInsets = resolveOptimalSafeInsetsForObstacle(
        { left: 0, top: 0, right: vw, bottom: vh },
        floatingObstacleRect,
        16,
      );
      const safeLeft = Math.max(20, obsInsets.left + 20);
      const safeTop = Math.max(58, obsInsets.top + 14);
      const safeRight = Math.max(safeLeft + 320, vw - Math.max(20, obsInsets.right + 20));
      const safeBottom = Math.max(safeTop + 260, vh - Math.max(24, obsInsets.bottom + 20));
      const availW = safeRight - safeLeft;
      const availH = safeBottom - safeTop;
      const next: BrowserRect = browserMaximized
        ? { x: safeLeft, y: safeTop, width: availW, height: availH }
        : (() => {
            const w = Math.min(availW, Math.max(680, Math.round(availW * 0.86)), 1180);
            const h = Math.min(availH, Math.max(440, Math.round(availH * 0.88)), 760);
            return {
              x: Math.round(safeLeft + (availW - w) / 2),
              y: Math.round(safeTop + (availH - h) / 2),
              width: w,
              height: h,
            };
          })();
      setBrowserRect((prev) =>
        prev.x === next.x &&
        prev.y === next.y &&
        prev.width === next.width &&
        prev.height === next.height
          ? prev
          : next,
      );
      return;
    }

    if (browserMaximized) return;
    if (!userPositionedBrowserRef.current) {
      const next = computeDefaultBrowserRect(
        vw,
        vh,
        clientId === 'mcp-console',
        apiBrowserTabs.length >= 2,
      );
      setBrowserRect((prev) =>
        prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height
          ? prev
          : next,
      );
      return;
    }
    const pad = clientId === 'mcp-console' || vw < 960 ? 16 : 20;
    const maxW = Math.max(320, vw - pad * 2);
    const maxH = Math.max(260, vh - 152);
    setBrowserRect((prev) => {
      const nextW = Math.min(prev.width, maxW);
      const nextH = Math.min(prev.height, maxH);
      const nextX = Math.max(pad, Math.min(vw - nextW - pad, prev.x));
      const nextY = Math.max(MAXIMIZE_TOP_OFFSET, Math.min(vh - nextH - 84, prev.y));
      if (
        nextW === prev.width &&
        nextH === prev.height &&
        nextX === prev.x &&
        nextY === prev.y
      ) {
        return prev;
      }
      return { x: nextX, y: nextY, width: nextW, height: nextH };
    });
  }, [
    stageViewport.width,
    stageViewport.height,
    browserMaximized,
    clientId,
    apiBrowserTabs.length,
    unifiedSpatialStage,
    floatingObstacleRect,
  ]);

  // Continuous 120 FPS /ws/display across AGENT_CONTROL <-> AWAITING_HUMAN <-> HUMAN_TAKEOVER
  // Keep the Agent Stage layout undisturbed during in-place AWAITING_HUMAN takeover; only run
  // classic desktop window reclamping when actually leaving Agent Stage.
  useEffect(() => {
    const wl = wlandRef.current;
    const el = containerRef.current;
    if (isAgentControl) {
      wasAgentStageRef.current = true;
      userPickedBrowserTabRef.current = false;
      if (hostBrowser.isHostBrowserModeRef.current && hostBrowser.activeSurfaceRef.current) {
        applyHostBrowserHandoffRef.current(hostBrowser.activeSurfaceRef.current, { changed: true });
      }
      requestAnimationFrame(() => publishCurrent());
      return;
    }

    agentGeomFetchedKeyRef.current = null;
    if (isAgentStage) {
      // AWAITING_HUMAN in-place takeover: stay on Agent Stage without desktop relayout churn.
      wasAgentStageRef.current = true;
      requestAnimationFrame(() => publishCurrent());
      return;
    }

    if (wasAgentStageRef.current) {
      wasAgentStageRef.current = false;
      if (wl && el) {
        syncStageBounds(wl, el);
        const vp = getStageViewport(el);
        const minContentTop = MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT;
        let cascadeIdx = 0;
        for (const vw of wl.view.windows()) {
          vw.element.style.transform = '';
          vw.element.style.transformOrigin = '';
          if (vw.maximized || vw.fullscreen) {
            continue;
          }
          const rawLeft = parseFloat(vw.element.style.left);
          const rawTop = parseFloat(vw.element.style.top);
          const winW = vw.element.offsetWidth || 720;
          const winH = vw.element.offsetHeight || 520;
          const maxW = Math.max(320, vp.width - 24);
          const maxH = Math.max(260, vp.height - minContentTop - DOCK_CLEARANCE);
          const needsResize = winW > maxW || winH > maxH;
          const clampedW = Math.min(winW, maxW);
          const clampedH = Math.min(winH, maxH);
          const offscreen =
            !Number.isFinite(rawLeft) ||
            rawLeft < 16 ||
            rawLeft + clampedW > vp.width - 16;
          const safeTop = Number.isFinite(rawTop)
            ? Math.max(minContentTop, Math.min(vp.height - 180, rawTop))
            : minContentTop + cascadeIdx * 24;
          const safeLeft = offscreen
            ? Math.max(16, Math.min(vp.width - clampedW - 16, 16 + cascadeIdx * 24))
            : rawLeft;
          if (offscreen || safeTop !== rawTop) {
            vw.element.style.left = `${safeLeft}px`;
            vw.element.style.top = `${safeTop}px`;
            wl.engine.setWindowPosition(vw.conn, vw.surface, safeLeft, safeTop);
            cascadeIdx += 1;
          }
          if (needsResize) {
            wl.engine.requestResize(vw.conn, vw.surface, clampedW, clampedH);
          }
        }
        publishCurrent();
        void refreshBrowserTabsRef.current();
      }
    }
  }, [isAgentControl, isAgentStage]);

  // Re-fit read-only scaled Wayland surfaces whenever viewport or browser frame changes during AGENT_CONTROL
  useEffect(() => {
    if (!isAgentControl) return;
    const raf = requestAnimationFrame(() => publishCurrent());
    return () => cancelAnimationFrame(raf);
  }, [isAgentControl, stageViewport.width, stageViewport.height, browserRect, browserMaximized, liveSurfaceCount]);

  // On-demand single lightweight JSON geometry lookup (zero polling, zero PNGs) for exact Agent pointer coordinates
  useEffect(() => {
    if (!isAgentControl || !actionHighlight) return;
    const targetKey = actionHighlight.windowKey || '__active__';
    if (agentGeomFetchedKeyRef.current === targetKey) return;
    agentGeomFetchedKeyRef.current = targetKey;
    let cancelled = false;
    void hubFetch('/api/agent/stage', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { ok?: boolean; windows?: AgentWindowGeometry[] } | null) => {
        if (cancelled || !data?.ok || !Array.isArray(data.windows)) return;
        const map: Record<string, AgentWindowGeometry> = {};
        for (const w of data.windows) {
          if (w.key && w.width > 0 && w.height > 0) {
            map[w.key] = { key: w.key, x: w.x, y: w.y, width: w.width, height: w.height };
          }
        }
        setAgentWindowGeoms(map);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isAgentControl, actionHighlight?.windowKey, actionHighlight?.actionId]);

  const windowShortcutsBlocked = controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN';

  useEffect(() => {
    if (unifiedSpatialStage || windowShortcutsBlocked || !hasEverBeenReady) return;

    const swallowedCodes = new Set<string>();
    const isEditableTarget = (node: EventTarget | null, host: HTMLElement | null): boolean => {
      if (!(node instanceof HTMLElement)) return false;
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node.closest('input, textarea, select')) return true;
      // wland focuses a hidden contentEditable IME sink inside containerRef; treat outside contentEditable as text input.
      if (node.isContentEditable && !host?.contains(node)) return true;
      return false;
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      sharedHumanInputCoordinator.noteKeyDown({
        key: ev.key,
        ctrlKey: ev.ctrlKey,
        metaKey: ev.metaKey,
        altKey: ev.altKey,
      });
      if (ev.repeat || !ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
      const side: SnapSide | null =
        ev.code === 'ArrowLeft'
          ? 'left'
          : ev.code === 'ArrowRight'
            ? 'right'
            : ev.code === 'KeyC'
              ? 'center'
              : null;
      if (!side) return;

      const wl = wlandRef.current;
      const host = containerRef.current;
      if (!wl || !host) return;

      const active = document.activeElement;
      if (isEditableTarget(active, host) || isEditableTarget(ev.target, host)) return;
      if (active instanceof HTMLElement && active.closest('[role="dialog"], .hi0-launcher')) {
        return;
      }
      const onCanvas =
        (active instanceof HTMLElement && (host.contains(active) || stageRef.current?.contains(active))) ||
        active === document.body ||
        active === document.documentElement ||
        active === null;
      if (!onCanvas) return;

      const entries = wl.windows().filter((e) => !isInternalWaylandUtilitySurface(e));
      const visible = entries.filter((e) => !e.minimized && !hiddenKeysRef.current.has(e.key));
      const target =
        visible.find((e) => e.focused) ??
        (lastFocusedRef.current ? visible.find((e) => e.key === lastFocusedRef.current) : undefined);
      if (!target) return;

      ev.preventDefault();
      ev.stopPropagation();
      swallowedCodes.add(ev.code);
      snapWindowByKey(wl, target.key, side, getStageViewport(host), pendingSnapsRef.current);
    };

    const onKeyUp = (ev: KeyboardEvent) => {
      if (!swallowedCodes.delete(ev.code)) return;
      ev.preventDefault();
      ev.stopPropagation();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [hasEverBeenReady, unifiedSpatialStage, windowShortcutsBlocked]);

  const [displaySleeping, setDisplaySleeping] = useState<boolean>(
    () => typeof document !== 'undefined' && shouldSleepHostBrowserStream(document.visibilityState),
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    let sleepTimer: number | null = null;
    const syncVisibility = () => {
      if (shouldSleepHostBrowserStream(document.visibilityState)) {
        if (sleepTimer === null) {
          sleepTimer = window.setTimeout(() => {
            sleepTimer = null;
            if (shouldSleepHostBrowserStream(document.visibilityState)) {
              setDisplaySleeping(true);
            }
          }, HOST_BROWSER_HIDDEN_SLEEP_MS);
        }
      } else {
        if (sleepTimer !== null) {
          window.clearTimeout(sleepTimer);
          sleepTimer = null;
        }
        setDisplaySleeping(false);
      }
    };
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      if (sleepTimer !== null) window.clearTimeout(sleepTimer);
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, []);

  const displayPaused = isWaylandDisplayPaused({
    vmLifecycleState,
    waylandReady,
    awaitingResumeReady,
  });
  const shouldConnectDisplay = shouldConnectWaylandDisplay({
    hasEverBeenReady,
    displaySleeping,
    vmLifecycleState,
    waylandReady,
    awaitingResumeReady,
  });

  useEffect(() => {
    if (!displayPaused) return;
    retryCountRef.current = 0;
    setTakenOver(false);
    setLinkStatus((prev) => (prev === 'connecting' ? prev : 'connecting'));
    syncWaylandSummaryFromList([]);
  }, [displayPaused]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !shouldConnectDisplay) return;

    let cancelled = false;
    let instance: Wland | null = null;
    let retryTimer: number | undefined;
    let resizeObserver: ResizeObserver | null = null;
    const surfaceLogicalSizes = new Map<string, string>();
    let commitRefitRaf = 0;
    initializedKnownKeysRef.current = false;
    knownKeysRef.current.clear();
    pendingSnapsRef.current.clear();
    setLinkStatus('connecting');
    setTakenOver(false);

    const syncBounds = (wl: Wland) => {
      if (isAgentControlRef.current) return;
      syncStageBounds(wl, el);
    };
    const boundsResizeCoalescer = createRafCoalescer<void>(() => {
      if (!cancelled && instance) syncBounds(instance);
    });

    type HubManualWindowLayout = {
      key: string;
      appId: string;
      x: number;
      y: number;
      width: number;
      height: number;
      layout?: 'left' | 'right' | 'center' | 'maximize';
      viewportWidth: number;
      viewportHeight: number;
      updatedAt: number;
    };
    const pendingAgentLayouts = new Map<string, HubManualWindowLayout>();

    const resolveHydratedRect = (
      item: HubManualWindowLayout,
      vp: ViewportSize,
    ): WindowRect => {
      if (item.layout === 'left' || item.layout === 'right' || item.layout === 'center') {
        // computeSnapRect already reserves LAYOUT_INSETS.top (60 + 34px titlebar) & bottom Dock clearance
        return computeSnapRect(item.layout, vp);
      }
      const srcW = Math.max(320, item.viewportWidth || 1280);
      const srcH = Math.max(240, item.viewportHeight || 800);
      const scaleX = vp.width / srcW;
      const scaleY = vp.height / srcH;
      const minW = 320;
      const maxW = Math.max(minW, vp.width - MAXIMIZE_SIDE_INSET * 2);
      const minTop = MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT;
      const maxH = Math.max(220, vp.height - minTop - DOCK_CLEARANCE);
      const width = Math.max(minW, Math.min(maxW, Math.round(item.width * scaleX)));
      const height = Math.max(220, Math.min(maxH, Math.round(item.height * scaleY)));
      const x = Math.max(
        MAXIMIZE_SIDE_INSET,
        Math.min(vp.width - width - MAXIMIZE_SIDE_INSET, Math.round(item.x * scaleX)),
      );
      const y = Math.max(
        minTop,
        Math.min(vp.height - height - DOCK_CLEARANCE, Math.round(item.y * scaleY)),
      );
      return { x, y, width, height };
    };

    const applyPendingAgentLayouts = (wl: Wland) => {
      if (pendingAgentLayouts.size === 0) return;
      const vp = getStageViewport(el);
      const viewWins = wl.view.windows();
      for (const [layoutKey, item] of Array.from(pendingAgentLayouts.entries())) {
        const targetNorm = (item.appId || '').trim().toLowerCase();
        const vw =
          viewWins.find((v) => v.key === item.key) ??
          (targetNorm
            ? viewWins.find((v) => (v.appId || '').trim().toLowerCase() === targetNorm)
            : undefined);
        if (!vw) continue;
        pendingAgentLayouts.delete(layoutKey);
        const raw = wl.windows().find((w) => w.key === vw.key);
        if (item.layout === 'maximize') {
          if (raw && !raw.maximized) raw.setMaximized(true);
        } else {
          if (raw?.maximized) raw.setMaximized(false);
          if (raw?.fullscreen) raw.setFullscreen(false);
          applyWindowRect(wl, vw, resolveHydratedRect(item, vp));
        }
      }
    };

    const hydrateManualLayouts = (wl: Wland) => {
      void hubFetch('/api/windows/layout', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (
            data: {
              ok?: boolean;
              focusedKey?: string | null;
              focusedAppId?: string | null;
              windows?: HubManualWindowLayout[];
            } | null,
          ) => {
            if (cancelled || !instance || !data?.ok) {
              return;
            }
            const layoutWins = Array.isArray(data.windows) ? data.windows : [];
            if (layoutWins.length > 0) {
              pendingAgentLayouts.clear();
              for (const item of layoutWins) {
                pendingAgentLayouts.set(item.key, item);
              }
              applyPendingAgentLayouts(wl);
            }

            // Raise and focus whichever Wayland window the Agent was actively operating before handoff
            const focusTargetKey = data.focusedKey ?? null;
            const focusTargetAppId = data.focusedAppId?.trim().toLowerCase() ?? null;
            if (focusTargetKey || focusTargetAppId) {
              const viewWins = wl.view.windows();
              const targetVw =
                (focusTargetKey ? viewWins.find((w) => w.key === focusTargetKey) : undefined) ??
                (focusTargetAppId
                  ? viewWins.find((w) => (w.appId || '').trim().toLowerCase() === focusTargetAppId)
                  : undefined);
              if (targetVw) {
                setBrowserFocused(false);
                raiseWindowKey(
                  targetVw.key,
                  targetVw.element,
                  true,
                );
                const liveWin = wl.windows().find((w) => w.key === targetVw.key);
                if (liveWin) {
                  if (liveWin.minimized) liveWin.restore();
                  liveWin.raise();
                }
                publish(wl);
              }
            }
          },
        )
        .catch(() => undefined);
    };

    const scheduleReconnect = () => {
      if (cancelled || retryTimer !== undefined) return;
      retryCountRef.current += 1;
      // Show quiet 'reconnecting' for transient blips (hub restart / Mac wake);
      // only escalate to the action pill after several failed attempts, while STILL retrying in background.
      setLinkStatus(retryCountRef.current >= 5 ? 'error' : 'reconnecting');
      const delayMs = Math.min(3000, 600 + (retryCountRef.current - 1) * 500);
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        if (!cancelled) setReconnectTick((n) => n + 1);
      }, delayMs);
    };

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = appendViewerTokenToUrl(
      `${protocol}://${window.location.host}/ws/display?clientId=${encodeURIComponent(clientId)}`,
    );

    const publish = (wl: Wland) => {
      if (cancelled) return;
      const rawSync = syncAllWindows(
        wl,
        appsRef.current,
        controlStateRef.current,
        hiddenKeysRef.current,
        knownKeysRef.current,
        initializedKnownKeysRef,
        lastFocusedRef,
        pendingSnapsRef.current,
        el,
        () => publish(wl),
        setDragSnapStable,
        buildZCoordinator(),
        handleWaylandStageSync,
        openWaylandWindowMenuRef.current,
        unifiedSpatialStageRef.current,
      );
      syncWaylandSummaryFromList(rawSync);
      const list = decorateUnifiedSpatialEntries(withHostBrowserWindowEntry(rawSync));
      if (unifiedSpatialStageRef.current) {
        applyWaylandCanvasProjection(waylandProjectionRef.current);
      }
      setLiveSurfaceCount(list.length);
      onWindowsChangeRef.current?.(list, wl.view.stats);
      reportWindowsToHub(list);
    };

    void createWland({
      container: el,
      wasm: wasmUrl,
      link: createWsLink(wsUrl),
      webgl: 'auto',
      decorations: 'server',
      manageDisplay: false,
      // Keep Wayland clipboard isolated from focus-triggered navigator.clipboard.readText()
      // polling (which repeatedly triggers browser clipboard-read permission popups);
      // explicit user paste gestures are bridged cleanly via the DOM `paste` event below.
      clipboard: false,
      dnd: true,
      onWindowsChange() {
        if (!instance || cancelled) return;
        applyPendingAgentLayouts(instance);
        publish(instance);
      },
      onFocusChange() {
        if (!instance || cancelled) return;
        publish(instance);
      },
      onEvent(ev) {
        if (cancelled) return;
        if (ev.type === 'open') {
          setTakenOver(false);
          setLinkStatus('connecting');
        } else if (ev.type === 'synced') {
          retryCountRef.current = 0;
          setTakenOver(false);
          setLinkStatus('synced');
          if (instance) {
            syncBounds(instance);
            publish(instance);
            if (!isAgentControlRef.current) {
              hydrateManualLayouts(instance);
            }
          }
        } else if (ev.type === 'commit') {
          if (ev.role === ROLE_TOPLEVEL && ev.logicalWidth > 0 && ev.logicalHeight > 0) {
            const key = `${ev.conn}:${ev.surface}`;
            const sig = `${ev.logicalWidth}x${ev.logicalHeight}`;
            if (surfaceLogicalSizes.get(key) !== sig) {
              surfaceLogicalSizes.set(key, sig);
              if (instance && !commitRefitRaf) {
                commitRefitRaf = requestAnimationFrame(() => {
                  commitRefitRaf = 0;
                  if (!cancelled && instance) publish(instance);
                });
              }
            }
          }
        } else if (ev.type === 'maximize' || ev.type === 'fullscreen') {
          if (instance) {
            const vw = instance.view.window(ev.conn, ev.surface);
            if (vw && !vw.maximized && !vw.fullscreen) {
              const pendingSide = pendingSnapsRef.current.get(vw.key);
              if (pendingSide) {
                pendingSnapsRef.current.delete(vw.key);
                applyWindowRect(instance, vw, computeSnapRect(pendingSide, getStageViewport(el)));
              }
            }
          }
        } else if (ev.type === 'close') {
          if (ev.takenOver) {
            setTakenOver(true);
            setLinkStatus('error');
          } else {
            scheduleReconnect();
          }
        } else if (ev.type === 'error') {
          scheduleReconnect();
        }
      },
    })
      .then((wl) => {
        if (cancelled) {
          wl.dispose();
          return;
        }
        instance = wl;
        wlandRef.current = wl;
        syncBounds(wl);
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            boundsResizeCoalescer.schedule(undefined);
          });
          resizeObserver.observe(el);
        }
        onWlandReadyRef.current?.(wl);
        publish(wl);
        // Auto-sync non-US browser keyboard layout; pre-check avoids loading wland/keymaps on US QWERTY and Safari/Firefox.
        if (!cancelled && typeof wl.engine.setKeymap === 'function') {
          void detectNonUsKeymap()
            .then((keymap) => {
              if (!cancelled && keymap) {
                wl.engine.setKeymap(keymap);
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {
        scheduleReconnect();
      });

    const notifyPasteConversionFailure = (reason: ConvertImageBlobToPngFailureReason) => {
      const translate = tRef.current;
      switch (reason) {
        case 'too_large':
          actionFeedbackRef.current.notifyWarning(
            translate('clipboard.paste.tooLargeTitle'),
            translate('clipboard.paste.tooLargeBody'),
          );
          break;
        case 'dimensions_exceeded':
          actionFeedbackRef.current.notifyWarning(
            translate('clipboard.paste.dimensionsExceededTitle'),
            translate('clipboard.paste.dimensionsExceededBody'),
          );
          break;
        case 'unsupported_format':
          actionFeedbackRef.current.notifyWarning(
            translate('clipboard.paste.unsupportedFormatTitle'),
            translate('clipboard.paste.unsupportedFormatBody'),
          );
          break;
        case 'decode_failed':
          actionFeedbackRef.current.notifyWarning(
            translate('clipboard.paste.decodeFailedTitle'),
            translate('clipboard.paste.decodeFailedBody'),
          );
          break;
      }
    };

    const notifyCopyImageFailure = (reason: CopyImageToClipboardFailureReason) => {
      const translate = tRef.current;
      if (reason === 'too_large') {
        actionFeedbackRef.current.notifyWarning(
          translate('clipboard.copy.tooLargeTitle'),
          translate('clipboard.copy.tooLargeBody'),
        );
        return;
      }
      const bodyKey =
        reason === 'api_unsupported'
          ? 'clipboard.copy.apiUnsupportedBody'
          : reason === 'permission_or_gesture_blocked'
            ? 'clipboard.copy.permissionDeniedBody'
            : 'clipboard.copy.writeFailedBody';
      actionFeedbackRef.current.notifyWarning(
        translate('clipboard.copy.failedTitle'),
        translate(bodyKey),
      );
    };

    const onExplicitPaste = (ev: ClipboardEvent) => {
      if (cancelled || !instance || isAgentControlRef.current) return;
      const imageBlob = extractPastedImageBlob(ev.clipboardData);
      if (imageBlob) {
        ev.preventDefault();
        void (async () => {
          try {
            const conversion = await convertImageBlobToPng(imageBlob);
            if (cancelled || !instance || isAgentControlRef.current) {
              return;
            }
            if (!conversion.ok) {
              notifyPasteConversionFailure(conversion.reason);
              return;
            }
            const pngBlob = conversion.blob;
            if (pngBlob.size === 0) {
              notifyPasteConversionFailure('decode_failed');
              return;
            }
            if (pngBlob.size > MAX_CLIPBOARD_IMAGE_BYTES) {
              notifyPasteConversionFailure('too_large');
              return;
            }
            const res = await hubFetch('/api/clipboard', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png' },
              body: pngBlob,
            });
            if (cancelled) return;
            if (!res.ok) {
              if (res.status === 413) {
                notifyPasteConversionFailure('too_large');
              } else {
                actionFeedbackRef.current.notifyWarning(
                  tRef.current('clipboard.paste.uploadFailedTitle'),
                  tRef.current('clipboard.paste.uploadFailedHttpBody', { status: res.status }),
                );
              }
              return;
            }
            const body = (await res.json()) as { ok?: boolean; sha256?: unknown };
            if (!cancelled && typeof body?.sha256 === 'string' && body.sha256) {
              lastSyncedGuestDigest = `image/png:${body.sha256}`;
              lastSyncedGuestEtag = `"image/png:${body.sha256}"`;
            }
          } catch {
            if (!cancelled && instance && !isAgentControlRef.current) {
              actionFeedbackRef.current.notifyWarning(
                tRef.current('clipboard.paste.uploadFailedTitle'),
                tRef.current('clipboard.paste.networkFailedBody'),
              );
            }
          }
        })();
        return;
      }
      const text = ev.clipboardData?.getData('text/plain');
      if (text) {
        lastSyncedGuestClipboard = text;
        lastSyncedGuestEtag = '';
        setSelectionText(instance.engine, text);
      }
    };
    el.addEventListener('paste', onExplicitPaste, true);

    // Bridge guest-to-host clipboard copy (image/png and plain text) on explicit user copy/cut
    // gestures without re-enabling focus-triggered navigator.clipboard.readText() polling.
    const GUEST_CLIPBOARD_SYNC_DELAY_MS = 100;
    const GUEST_CLIPBOARD_RETRY_DELAY_MS = 150;
    const CLIPBOARD_ACCEPT_HEADER = 'image/png, application/json';
    const PENDING_GUEST_IMAGE_TOAST_ID = 'clipboard-guest-image-blocked';
    const PENDING_GUEST_IMAGE_TOAST_DURATION_MS = 10_000;
    let clipboardSyncTimer: number | undefined;
    let clipboardSyncSeq = 0;
    let lastSyncedGuestClipboard = '';
    let lastSyncedGuestDigest = '';
    let lastSyncedGuestEtag = '';
    let isSyncingHostClipboard = false;
    let pendingGuestImage: {
      blob: Blob;
      digest: string;
      etag: string;
    } | null = null;

    const clearPendingGuestImage = (shouldDismissToast = false) => {
      pendingGuestImage = null;
      if (shouldDismissToast) {
        actionFeedbackRef.current.dismissToast(PENDING_GUEST_IMAGE_TOAST_ID);
      }
    };

    // Seed baseline guest clipboard state on mount via HEAD without downloading any payload body
    // or modifying the host clipboard so an early terminal Ctrl+C (SIGINT) never overwrites host
    // clipboard contents with pre-existing guest data.
    void hubFetch('/api/clipboard', {
      method: 'HEAD',
      cache: 'no-store',
      headers: { Accept: CLIPBOARD_ACCEPT_HEADER },
    })
      .then((res) => {
        if (cancelled || clipboardSyncSeq !== 0 || !res.ok) return;
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const digestHeader = (res.headers.get('x-hi0-clipboard-sha256') || '').trim();
        const etagHeader = (res.headers.get('etag') || '').trim();
        if (contentType.startsWith('image/png')) {
          if (digestHeader) {
            lastSyncedGuestDigest = `image/png:${digestHeader}`;
          }
          if (etagHeader) {
            lastSyncedGuestEtag = etagHeader;
          } else if (digestHeader) {
            lastSyncedGuestEtag = `"image/png:${digestHeader}"`;
          }
          return;
        }
        if (digestHeader) {
          lastSyncedGuestDigest = `text/plain:${digestHeader}`;
        }
        if (etagHeader) {
          lastSyncedGuestEtag = etagHeader;
        } else if (digestHeader) {
          lastSyncedGuestEtag = `"text/plain:${digestHeader}"`;
        }
      })
      .catch(() => {});

    const runGuestClipboardSync = async (seq: number, attempt: number): Promise<void> => {
      if (cancelled || !instance || isAgentControlRef.current || seq !== clipboardSyncSeq) {
        return;
      }
      try {
        const reqHeaders: Record<string, string> = { Accept: CLIPBOARD_ACCEPT_HEADER };
        if (lastSyncedGuestEtag) {
          reqHeaders['If-None-Match'] = lastSyncedGuestEtag;
        }
        const res = await hubFetch('/api/clipboard', {
          cache: 'no-store',
          headers: reqHeaders,
        });
        if (cancelled || !instance || isAgentControlRef.current || seq !== clipboardSyncSeq) {
          return;
        }
        if (res.status === 304) {
          const etagHeader = (res.headers.get('etag') || '').trim();
          if (etagHeader) {
            lastSyncedGuestEtag = etagHeader;
          }
          if (attempt === 0) {
            clipboardSyncTimer = window.setTimeout(() => {
              clipboardSyncTimer = undefined;
              void runGuestClipboardSync(seq, 1);
            }, GUEST_CLIPBOARD_RETRY_DELAY_MS);
          }
          return;
        }
        if (!res.ok) {
          if (res.status === 413) {
            actionFeedbackRef.current.notifyWarning(
              tRef.current('clipboard.copy.tooLargeTitle'),
              tRef.current('clipboard.copy.tooLargeBody'),
            );
          } else {
            actionFeedbackRef.current.notifyWarning(
              tRef.current('clipboard.copy.failedTitle'),
              tRef.current('clipboard.copy.httpFailedBody', { status: res.status }),
            );
          }
          return;
        }
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const digestHeader = (res.headers.get('x-hi0-clipboard-sha256') || '').trim();
        const etagHeader = (res.headers.get('etag') || '').trim();
        if (contentType.startsWith('image/png')) {
          const imageDigest = digestHeader ? `image/png:${digestHeader}` : '';
          if (attempt === 0 && imageDigest && imageDigest === lastSyncedGuestDigest) {
            clipboardSyncTimer = window.setTimeout(() => {
              clipboardSyncTimer = undefined;
              void runGuestClipboardSync(seq, 1);
            }, GUEST_CLIPBOARD_RETRY_DELAY_MS);
            return;
          }
          if (imageDigest && imageDigest === lastSyncedGuestDigest) return;
          const blob = await res.blob();
          if (cancelled || !instance || isAgentControlRef.current || seq !== clipboardSyncSeq) {
            return;
          }
          if (blob.size === 0) {
            if (attempt === 0) {
              clipboardSyncTimer = window.setTimeout(() => {
                clipboardSyncTimer = undefined;
                void runGuestClipboardSync(seq, 1);
              }, GUEST_CLIPBOARD_RETRY_DELAY_MS);
            }
            return;
          }
          if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES) {
            actionFeedbackRef.current.notifyWarning(
              tRef.current('clipboard.copy.tooLargeTitle'),
              tRef.current('clipboard.copy.tooLargeBody'),
            );
            return;
          }
          isSyncingHostClipboard = true;
          try {
            const copyResult = await copyImageToClipboard(blob);
            if (copyResult.ok) {
              if (imageDigest) {
                lastSyncedGuestDigest = imageDigest;
              }
              if (etagHeader) {
                lastSyncedGuestEtag = etagHeader;
              } else if (imageDigest) {
                lastSyncedGuestEtag = `"${imageDigest}"`;
              }
            } else if (copyResult.reason === 'permission_or_gesture_blocked') {
              if (cancelled || !instance || isAgentControlRef.current || seq !== clipboardSyncSeq) {
                return;
              }
              const retained = {
                blob,
                digest: imageDigest,
                etag: etagHeader,
              };
              pendingGuestImage = retained;
              actionFeedbackRef.current.pushToast(
                {
                  id: PENDING_GUEST_IMAGE_TOAST_ID,
                  tone: 'warning',
                  title: tRef.current('clipboard.copy.failedTitle'),
                  body: tRef.current('clipboard.copy.blockedBody'),
                  actionLabel: tRef.current('clipboard.copy.actionCopyImage'),
                  onAction: () => {
                    const pending = pendingGuestImage;
                    if (!pending || pending.blob !== retained.blob || cancelled) return;
                    pendingGuestImage = null;
                    isSyncingHostClipboard = true;
                    void copyImageToClipboard(pending.blob)
                      .then((retryResult) => {
                        if (retryResult.ok) {
                          if (pending.digest) {
                            lastSyncedGuestDigest = pending.digest;
                          }
                          if (pending.etag) {
                            lastSyncedGuestEtag = pending.etag;
                          } else if (pending.digest) {
                            lastSyncedGuestEtag = `"${pending.digest}"`;
                          }
                          return;
                        }
                        if (!cancelled && instance && !isAgentControlRef.current) {
                          notifyCopyImageFailure(retryResult.reason);
                        }
                      })
                      .finally(() => {
                        isSyncingHostClipboard = false;
                      });
                  },
                  onDismiss: () => {
                    if (pendingGuestImage?.blob === retained.blob) {
                      pendingGuestImage = null;
                    }
                  },
                },
                PENDING_GUEST_IMAGE_TOAST_DURATION_MS,
              );
            } else {
              notifyCopyImageFailure(copyResult.reason);
            }
          } finally {
            isSyncingHostClipboard = false;
          }
          return;
        }
        const body = (await res.json()) as { ok?: boolean; text?: unknown };
        if (cancelled || !instance || isAgentControlRef.current || seq !== clipboardSyncSeq) {
          return;
        }
        const text = typeof body?.text === 'string' ? body.text : '';
        const textDigest = digestHeader ? `text/plain:${digestHeader}` : '';
        const unchanged =
          !text ||
          text === lastSyncedGuestClipboard ||
          (Boolean(textDigest) && textDigest === lastSyncedGuestDigest);
        if (attempt === 0 && unchanged) {
          clipboardSyncTimer = window.setTimeout(() => {
            clipboardSyncTimer = undefined;
            void runGuestClipboardSync(seq, 1);
          }, GUEST_CLIPBOARD_RETRY_DELAY_MS);
          return;
        }
        if (unchanged) return;
        isSyncingHostClipboard = true;
        try {
          const ok = await copyTextToClipboard(text);
          if (ok) {
            lastSyncedGuestClipboard = text;
            if (textDigest) {
              lastSyncedGuestDigest = textDigest;
            }
            if (etagHeader) {
              lastSyncedGuestEtag = etagHeader;
            } else if (textDigest) {
              lastSyncedGuestEtag = `"${textDigest}"`;
            }
          }
        } finally {
          isSyncingHostClipboard = false;
        }
      } catch {
        // Fail silently when guest clipboard is unavailable or host denies clipboard write.
      }
    };

    const scheduleGuestClipboardSync = () => {
      if (cancelled || !instance || isAgentControlRef.current || isSyncingHostClipboard) return;
      clearPendingGuestImage(true);
      if (clipboardSyncTimer !== undefined) {
        window.clearTimeout(clipboardSyncTimer);
        clipboardSyncTimer = undefined;
      }
      clipboardSyncSeq += 1;
      const seq = clipboardSyncSeq;
      clipboardSyncTimer = window.setTimeout(() => {
        clipboardSyncTimer = undefined;
        void runGuestClipboardSync(seq, 0);
      }, GUEST_CLIPBOARD_SYNC_DELAY_MS);
    };

    const onExplicitCopyOrCut = () => {
      if (cancelled || !instance || isAgentControlRef.current || isSyncingHostClipboard) return;
      scheduleGuestClipboardSync();
    };

    const onCopyShortcutKeyDown = (ev: KeyboardEvent) => {
      if (cancelled || !instance || isAgentControlRef.current || isSyncingHostClipboard) return;
      if (ev.repeat || ev.isComposing || ev.keyCode === 229 || ev.altKey) return;
      const key = typeof ev.key === 'string' ? ev.key.toLowerCase() : '';
      const isCtrlCopyOrCut = ev.ctrlKey && !ev.metaKey && !ev.shiftKey && (key === 'c' || key === 'x');
      const isMetaCopyOrCut = ev.metaKey && !ev.ctrlKey && !ev.shiftKey && (key === 'c' || key === 'x');
      const isCtrlShiftCopy = ev.ctrlKey && !ev.metaKey && ev.shiftKey && key === 'c';
      if (isCtrlCopyOrCut || isMetaCopyOrCut || isCtrlShiftCopy) {
        scheduleGuestClipboardSync();
      }
    };

    el.addEventListener('copy', onExplicitCopyOrCut, true);
    el.addEventListener('cut', onExplicitCopyOrCut, true);
    el.addEventListener('keydown', onCopyShortcutKeyDown, true);

    // Guard wland's hidden contentEditable IME sink against duplicate `keydown` + `beforeinput(insertText)`
    // character insertion (e.g. CDP/WebView synthetic char dispatch or non-composing text events firing
    // right after a printable `keydown` that wland already forwarded via wl_keyboard.key).
    // Preserves IME composition (`isComposing` / `keyCode === 229`), multi-char dictation, and paste.
    let lastSinkKey: { key: string; at: number } | null = null;
    const isWlandSinkTarget = (target: EventTarget | null): boolean =>
      target instanceof HTMLElement && target.isContentEditable && el.contains(target);
    const onSinkKeyDownCapture = (ev: KeyboardEvent) => {
      if (
        !isWlandSinkTarget(ev.target) ||
        ev.isComposing ||
        ev.keyCode === 229 ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.altKey
      ) {
        return;
      }
      if (typeof ev.key === 'string' && ev.key.length === 1) {
        lastSinkKey = { key: ev.key, at: performance.now() };
      } else {
        lastSinkKey = null;
      }
    };
    const onSinkBeforeInputCapture = (ev: InputEvent) => {
      if (
        !isWlandSinkTarget(ev.target) ||
        ev.isComposing ||
        ev.inputType !== 'insertText' ||
        typeof ev.data !== 'string' ||
        ev.data.length !== 1 ||
        !lastSinkKey
      ) {
        return;
      }
      if (ev.data === lastSinkKey.key && performance.now() - lastSinkKey.at <= 45) {
        lastSinkKey = null;
        ev.preventDefault();
        ev.stopImmediatePropagation();
      }
    };
    el.addEventListener('keydown', onSinkKeyDownCapture, true);
    el.addEventListener('beforeinput', onSinkBeforeInputCapture, true);

    const onWakeOrVisible = () => {
      if (cancelled || document.visibilityState === 'hidden') return;
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
        retryCountRef.current = 0;
        setReconnectTick((n) => n + 1);
      }
    };
    window.addEventListener('online', onWakeOrVisible);
    document.addEventListener('visibilitychange', onWakeOrVisible);

    return () => {
      cancelled = true;
      clipboardSyncSeq += 1;
      clearPendingGuestImage(true);
      if (clipboardSyncTimer !== undefined) {
        window.clearTimeout(clipboardSyncTimer);
        clipboardSyncTimer = undefined;
      }
      el.removeEventListener('paste', onExplicitPaste, true);
      el.removeEventListener('copy', onExplicitCopyOrCut, true);
      el.removeEventListener('cut', onExplicitCopyOrCut, true);
      el.removeEventListener('keydown', onCopyShortcutKeyDown, true);
      el.removeEventListener('keydown', onSinkKeyDownCapture, true);
      el.removeEventListener('beforeinput', onSinkBeforeInputCapture, true);
      window.removeEventListener('online', onWakeOrVisible);
      document.removeEventListener('visibilitychange', onWakeOrVisible);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      if (commitRefitRaf) {
        cancelAnimationFrame(commitRefitRaf);
        commitRefitRaf = 0;
      }
      surfaceLogicalSizes.clear();
      if (windowReportTimerRef.current !== null) {
        window.clearTimeout(windowReportTimerRef.current);
        windowReportTimerRef.current = null;
      }
      lastReportedWindowsJsonRef.current = '';
      boundsResizeCoalescer.cancel();
      resizeObserver?.disconnect();
      initializedKnownKeysRef.current = false;
      knownKeysRef.current.clear();
      pendingSnapsRef.current.clear();
      setDragSnapZone(null);
      wlandRef.current = null;
      onWlandReadyRef.current?.(null);
      onWindowsChangeRef.current?.(withHostBrowserWindowEntry([]), { webgl: 0, canvas2d: 0 });
      instance?.dispose();
    };
  }, [shouldConnectDisplay, reconnectTick, clientId]);

  const snapPreviewRect = (() => {
    if (!dragSnapZone) return null;
    const vp = getStageViewport(containerRef.current);
    if (dragSnapZone === 'left' || dragSnapZone === 'right') {
      const content = computeSnapRect(dragSnapZone, vp);
      const visualTop = Math.max(MAXIMIZE_TOP_OFFSET, content.y - TITLEBAR_HEIGHT);
      return {
        x: content.x,
        y: visualTop,
        width: content.width,
        height: content.height + (content.y - visualTop),
      };
    }
    return {
      x: MAXIMIZE_SIDE_INSET,
      y: MAXIMIZE_TOP_OFFSET,
      width: Math.max(200, vp.width - MAXIMIZE_SIDE_INSET * 2),
      height: Math.max(200, vp.height - MAXIMIZE_TOP_OFFSET - DOCK_CLEARANCE),
    };
  })();

  const hasBrowserWindow =
    (hostBrowser.isHostBrowserMode && apiBrowserTabs.length > 0) ||
    (showBrowserInstallGuide && !hostBrowser.isHostBrowserMode);

  useEffect(() => {
    publishCurrent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hostBrowser.isHostBrowserMode,
    apiBrowserTabs,
    activeDesktopId,
    openTaskDesktopIds,
    browserActiveTabId,
    browserMinimized,
    browserMaximized,
    browserFocused,
    browserPreferredLayout,
    focusedWaylandKey,
    waylandSpatialCards.length,
    showBrowserInstallGuide,
  ]);

  useEffect(() => {
    const prevKnown = knownDeliverableIdsForRevealRef.current;
    const nextIds = new Set(spatialDeliverables.map((item) => item.outputId));
    let hasNewDeliverable = false;
    for (const id of nextIds) {
      if (!prevKnown.has(id)) {
        hasNewDeliverable = true;
        break;
      }
    }
    knownDeliverableIdsForRevealRef.current = nextIds;
    if (hasNewDeliverable && browserMinimizedRef.current) {
      setBrowserMinimized(false);
      browserMinimizedRef.current = false;
    }
  }, [spatialDeliverables]);

  const hasTaskWindow = Boolean(spatialTaskWindow);
  const lastRevealedTaskRunIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!spatialTaskWindow) {
      lastRevealedTaskRunIdRef.current = null;
      return;
    }
    if (
      spatialTaskWindow.runId !== lastRevealedTaskRunIdRef.current &&
      browserMinimizedRef.current
    ) {
      lastRevealedTaskRunIdRef.current = spatialTaskWindow.runId;
      setBrowserMinimized(false);
      browserMinimizedRef.current = false;
    }
  }, [spatialTaskWindow]);

  const isHomeDesktop = activeDesktopId === 'home';
  const openTaskDesktopIdSet = new Set(openTaskDesktopIds ?? []);
  const scopedBrowserTabs = (() => {
    if (!activeDesktopId) return apiBrowserTabs;
    if (isHomeDesktop) {
      // Home Desktop (Desktop 0) hosts Personal Agent fast-reflex & user-opened browser tabs:
      // exclude only tabs explicitly owned by another open Task Desktop or External MCP Agent.
      return apiBrowserTabs.filter(
        (tab) =>
          !tab.ownerClient &&
          (!tab.ownerSessionId || !openTaskDesktopIdSet.has(tab.ownerSessionId)),
      );
    }
    if (activeDesktopId.startsWith('ext:')) {
      const targetClient = activeDesktopId.slice('ext:'.length);
      const owned = apiBrowserTabs.filter((tab) => tab.ownerClient === targetClient);
      if (owned.length > 0) return owned;
      return apiBrowserTabs.filter((tab) => !tab.ownerSessionId && !tab.ownerClient);
    }
    const owned = apiBrowserTabs.filter((tab) => tab.ownerSessionId === activeDesktopId);
    if (owned.length > 0) return owned;
    // When a Task Desktop automates a shared Home/Main browser tab (e.g. a live webpage already
    // open before the Task Desktop spawned), keep that shared tab visible inside the Task Desktop
    // while still excluding tabs owned by OTHER open Task Desktops or external MCP clients.
    return apiBrowserTabs.filter(
      (tab) =>
        !tab.ownerClient &&
        (!tab.ownerSessionId ||
          tab.ownerSessionId === activeDesktopId ||
          !openTaskDesktopIdSet.has(tab.ownerSessionId)),
    );
  })();
  const scopedBrowserActiveTabId =
    scopedBrowserTabs.some((tab) => tab.id === browserActiveTabId)
      ? browserActiveTabId
      : (scopedBrowserTabs[0]?.id ?? null);

  const effectiveBrowserLayout = resolveEffectiveBrowserLayoutMode(
    scopedBrowserTabs.length,
    browserPreferredLayout,
    hasSpatialDeliverable || hasTaskWindow,
    unifiedSpatialStage ? waylandSpatialCards.length : 0,
  );
  const isFullscreenCanvasOverview =
    effectiveBrowserLayout === 'overview' && !showBrowserInstallGuide;
  const shouldRenderBrowserWindow =
    !browserMinimized &&
    ((hostBrowser.isHostBrowserMode && scopedBrowserTabs.length > 0) ||
      (showBrowserInstallGuide && !hostBrowser.isHostBrowserMode) ||
      hasSpatialDeliverable ||
      hasTaskWindow ||
      (unifiedSpatialStage && waylandSpatialCards.length > 0));

  useEffect(() => {
    if (!unifiedSpatialStage) return;
    applyWaylandCanvasProjection(waylandProjectionRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserMinimized, shouldRenderBrowserWindow, unifiedSpatialStage]);

  const restoreStageItem = (item: SpatialStageWindowItem) => {
    setBrowserMinimized(false);
    browserMinimizedRef.current = false;
    try {
      sessionStorage.removeItem('hi0.browser.minimized');
    } catch {
      // Ignore
    }
    if (item.kind === 'wayland' && item.waylandKey) {
      focusedWaylandKeyRef.current = item.waylandKey;
      setFocusedWaylandKey(item.waylandKey);
      browserPreferredLayoutRef.current = 'single';
      setBrowserPreferredLayout('single');
      const live = wlandRef.current?.windows().find((w) => w.key === item.waylandKey);
      if (live) {
        live.setVisible(true);
        if (live.minimized) live.restore();
        live.raise();
      }
      requestAnimationFrame(() => publishCurrent());
      return;
    }
    if (item.kind === 'browser-tab' && item.tabId) {
      focusedWaylandKeyRef.current = null;
      setFocusedWaylandKey(null);
      browserPreferredLayoutRef.current = 'single';
      setBrowserPreferredLayout('single');
      handleBrowserSelectTab(item.tabId);
      return;
    }
    restoreHostBrowser(false);
  };

  const closeStageItem = (item: SpatialStageWindowItem) => {
    if (item.kind === 'browser-tab' && item.tabId) {
      handleBrowserCloseTab(item.tabId);
      return;
    }
    if (item.kind === 'wayland' && item.waylandKey) {
      wlandRef.current?.windows().find((w) => w.key === item.waylandKey)?.close();
      return;
    }
    if (item.kind === 'deliverable' && item.outputId) {
      dismissSpatialDeliverable(item.outputId);
    }
  };

  useEffect(() => {
    if (!browserMinimized || waylandSpatialCards.length === 0) return;
    const missingAny = waylandSpatialCards.some((card) => !waylandSnapshotsRef.current.has(card.key));
    if (!missingAny) return;
    const timer = window.setTimeout(() => {
      captureWaylandSnapshots();
    }, 180);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserMinimized, waylandSpatialCards]);

  useEffect(() => {
    const tabCount = hostBrowser.isHostBrowserMode ? scopedBrowserTabs.length : 0;
    const titles = scopedBrowserTabs
      .map((tab) => (tab.title || tab.url || '').trim())
      .filter(Boolean)
      .slice(0, 4);
    const rawStageItems: SpatialStageWindowItem[] = [
      ...(hostBrowser.isHostBrowserMode
        ? scopedBrowserTabs.map((tab): SpatialStageWindowItem => {
            const isNew = isNewTabBrowserUrl(tab.url);
            let host = '';
            if (!isNew && tab.url) {
              try {
                host = new URL(tab.url).host;
              } catch {
                host = tab.url;
              }
            }
            const cleanTitle = isNew
              ? t('browser.newTab')
              : (tab.title || host || t('catalog.app.browser')).trim();
            return {
              id: `tab:${tab.id}`,
              kind: 'browser-tab',
              tabId: tab.id,
              appId: 'chromium',
              title: cleanTitle,
              subtitle: host || 'Chromium',
              url: tab.url,
              canGoBack: Boolean(tab.canGoBack),
              canGoForward: Boolean(tab.canGoForward),
              snapshotUrl: isNew ? null : buildBrowserTabSnapshotUrl(tab),
              isNewTab: isNew,
            };
          })
        : []),
      ...(unifiedSpatialStage
        ? waylandSpatialCards.map((card): SpatialStageWindowItem => {
            const appLabel = card.app ? formatAppTitle(card.app, locale) : '';
            const subtitle =
              appLabel && appLabel.toLowerCase() !== card.title.toLowerCase()
                ? appLabel
                : undefined;
            return {
              id: `wayland:${card.key}`,
              kind: 'wayland',
              waylandKey: card.key,
              appId: card.appId,
              app: card.app,
              title: card.title,
              ...(subtitle ? { subtitle } : {}),
              snapshotUrl: waylandSnapshots.get(card.key) ?? null,
            };
          })
        : []),
      ...spatialDeliverables.map((d): SpatialStageWindowItem => ({
        id: `deliverable:${d.outputId}`,
        kind: 'deliverable',
        outputId: d.outputId,
        appId: 'deliverable',
        title: (d.document?.title || d.title || t('managed.deliverable.cardBadge')).trim(),
      })),
    ];
    // Order the most recently focused window to the front (index 0) of the desktop window stack
    const frontId =
      unifiedSpatialStage && focusedWaylandKey
        ? `wayland:${focusedWaylandKey}`
        : browserActiveTabId
          ? `tab:${browserActiveTabId}`
          : null;
    const stageItems: SpatialStageWindowItem[] = frontId
      ? [
          ...rawStageItems.filter((item) => item.id === frontId),
          ...rawStageItems.filter((item) => item.id !== frontId),
        ]
      : rawStageItems;
    onBrowserCanvasSummaryChangeRef.current?.({
      tabCount,
      minimized: browserMinimized,
      stageVisible: shouldRenderBrowserWindow,
      overviewActive: shouldRenderBrowserWindow && isFullscreenCanvasOverview,
      titles,
      restoreCanvas: (preferOverview = true) => restoreHostBrowser(preferOverview),
      waylandWindowCount: waylandWindowSummary.count,
      waylandTitles: waylandWindowSummary.titles,
      switchToWaylandDesktop: () => switchToWaylandDesktop(),
      stageItems,
      parkToDesktop: () => parkStageToDesktop(),
      restoreStageItem: (item) => restoreStageItem(item),
      closeStageItem: (item) => closeStageItem(item),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hostBrowser.isHostBrowserMode,
    apiBrowserTabs,
    activeDesktopId,
    openTaskDesktopIds,
    browserActiveTabId,
    browserMinimized,
    shouldRenderBrowserWindow,
    isFullscreenCanvasOverview,
    waylandWindowSummary,
    waylandSpatialCards,
    waylandSnapshots,
    focusedWaylandKey,
    spatialDeliverables,
    unifiedSpatialStage,
    locale,
  ]);

  const handleBrowserSelectTab = (tabId: string) => {
    userPickedBrowserTabRef.current = true;
    lastServerActiveTabIdRef.current = tabId;
    if (unifiedSpatialStageRef.current) {
      focusedWaylandKeyRef.current = null;
      setFocusedWaylandKey(null);
    }
    setBrowserActiveTabId(tabId);
    browserActiveTabIdRef.current = tabId;
    setBrowserNavError(null);
    focusActiveBrowserSurface();
    requestAnimationFrame(() => publishCurrent());
    void hubFetch('/api/browser/tabs/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId }),
    })
      .then(() => refreshBrowserTabsRef.current())
      .catch(() => null);
  };

  const formatBrowserNavError = (code?: string, fallback?: string): string => {
    switch (code) {
      case 'INVALID_URL':
        return t('browser.error.invalidUrl');
      case 'BLOCKED_URL':
        return t('browser.error.blockedUrl');
      case 'PREVIEW_NOT_FOUND':
        return t('browser.error.previewNotFound');
      case 'HOST_BROWSER_UNAVAILABLE':
        return t('browser.error.unavailable');
      default:
        return fallback?.trim() || t('browser.error.navigateFailed');
    }
  };

  const handleBrowserNewTab = (url?: string): Promise<boolean> => {
    clearBrowserClosingState();
    browserClosingIdsRef.current.clear();
    setBrowserNavError(null);
    return hubFetch('/api/browser/tabs/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(url ? { url } : {}),
    })
      .then(async (r) => {
        const parsed = (await r.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          code?: string;
          error?: string;
          tab?: BrowserTabItem;
          tabs?: BrowserTabItem[];
          activeTabId?: string | null;
        };
        return { ok: r.ok && parsed.ok !== false, data: parsed };
      })
      .then(({ ok, data }) => {
        if (!ok) {
          if (data.code === 'HOST_BROWSER_UNAVAILABLE') {
            showBrowserInstallGuideRef.current = true;
            setShowBrowserInstallGuide(true);
            setBrowserMinimized(false);
            browserMinimizedRef.current = false;
            focusActiveBrowserSurface();
            requestAnimationFrame(() => publishCurrent());
            return true;
          }
          setBrowserNavError(formatBrowserNavError(data.code, data.error));
          return false;
        }
        hostBrowser.markHostBrowserMode();
        if (browserMinimizedRef.current) {
          setBrowserMinimized(false);
          browserMinimizedRef.current = false;
          try {
            sessionStorage.removeItem('hi0.browser.minimized');
          } catch {
            // Ignore
          }
        }
        if (data.tab?.id) browserClosingIdsRef.current.delete(data.tab.id);
        const nextTabs = Array.isArray(data.tabs)
          ? data.tabs.filter((item) => !browserClosingIdsRef.current.has(item.id))
          : data.tab
            ? [...apiBrowserTabsRef.current.filter((item) => item.id !== data.tab!.id), data.tab]
            : apiBrowserTabsRef.current;
        const nextActiveId = data.tab?.id ?? data.activeTabId ?? nextTabs[0]?.id ?? null;
        if (nextActiveId) {
          userPickedBrowserTabRef.current = true;
          lastServerActiveTabIdRef.current = nextActiveId;
        }
        if (unifiedSpatialStageRef.current && !isAgentControlRef.current) {
          focusedWaylandKeyRef.current = null;
          setFocusedWaylandKey(null);
          browserPreferredLayoutRef.current = 'single';
          setBrowserPreferredLayout('single');
        }
        applyHostBrowserTabs(nextTabs, nextActiveId, true);
        focusActiveBrowserSurface();
        if (!Array.isArray(data.tabs)) void refreshBrowserTabsRef.current();
        return true;
      })
      .catch(() => {
        setBrowserNavError(t('browser.error.navigateFailed'));
        return false;
      });
  };

  const openHostBrowserRef = useRef<(url?: string) => Promise<boolean>>(async () => false);
  openHostBrowserRef.current = async (url?: string) => {
    clearBrowserClosingState();
    browserClosingIdsRef.current.clear();
    if (!hostBrowser.isHostBrowserModeRef.current) {
      const nowAvailable = await hostBrowser.refreshStatus();
      if (!nowAvailable) {
        showBrowserInstallGuideRef.current = true;
        setShowBrowserInstallGuide(true);
        setBrowserMinimized(false);
        browserMinimizedRef.current = false;
        focusActiveBrowserSurface();
        requestAnimationFrame(() => publishCurrent());
        return true;
      }
    }
    if (url) {
      const matchedTabId = matchBrowserTabBySourceUrl(apiBrowserTabsRef.current, url, {
        allowHostFallback: false,
      });
      if (matchedTabId) {
        if (browserMinimizedRef.current) {
          setBrowserMinimized(false);
          browserMinimizedRef.current = false;
          try {
            sessionStorage.removeItem('hi0.browser.minimized');
          } catch {
            // Ignore
          }
        }
        if (apiBrowserTabsRef.current.length >= 1) {
          setBrowserPreferredLayout('single');
        }
        handleBrowserSelectTab(matchedTabId);
        return true;
      }
      return handleBrowserNewTab(url);
    }
    if (apiBrowserTabsRef.current.length > 0) {
      restoreHostBrowser();
      return true;
    }
    return handleBrowserNewTab();
  };

  useEffect(() => {
    const open = (url?: string) => openHostBrowserRef.current(url);
    onHostBrowserOpenReadyRef.current?.(open);
    return () => onHostBrowserOpenReadyRef.current?.(null);
  }, []);

  const handleBrowserCloseTab = (tabId: string) => {
    const closingTab = apiBrowserTabsRef.current.find((item) => item.id === tabId);
    if (closingTab?.url && !isNewTabBrowserUrl(closingTab.url)) {
      closedBrowserUrlsRef.current.push(closingTab.url);
      if (closedBrowserUrlsRef.current.length > 20) {
        closedBrowserUrlsRef.current.shift();
      }
    }
    const remainingTabs = apiBrowserTabsRef.current.filter((item) => item.id !== tabId);
    if (remainingTabs.length === 0) {
      closeHostBrowser();
      return;
    }

    browserClosingIdsRef.current.add(tabId);
    const closingIdx = apiBrowserTabsRef.current.findIndex((item) => item.id === tabId);
    const nextActiveId =
      browserActiveTabIdRef.current === tabId
        ? (remainingTabs[Math.min(Math.max(closingIdx, 0), remainingTabs.length - 1)]?.id ?? null)
        : browserActiveTabIdRef.current;

    setApiBrowserTabs((prev) => {
      const next = prev.filter((item) => item.id !== tabId);
      apiBrowserTabsRef.current = next;
      return next;
    });
    if (nextActiveId !== browserActiveTabIdRef.current) {
      setBrowserActiveTabId(nextActiveId);
      browserActiveTabIdRef.current = nextActiveId;
    }
    requestAnimationFrame(() => publishCurrent());

    void hubFetch('/api/browser/tabs/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId }),
    })
      .then((r) => r.json())
      .then((data: { ok?: boolean; activeTabId?: string | null; tabs?: BrowserTabItem[] }) => {
        if (data.ok !== false && !browserClosingAllRef.current) {
          if (Array.isArray(data.tabs)) {
            if (!data.tabs.some((item) => item.id === tabId)) browserClosingIdsRef.current.delete(tabId);
            const nextTabs = data.tabs.filter((item) => !browserClosingIdsRef.current.has(item.id));
            setApiBrowserTabs(nextTabs);
            apiBrowserTabsRef.current = nextTabs;
          }
          requestAnimationFrame(() => publishCurrent());
        }
      })
      .catch(() => null);
  };

  const handleBrowserNavigate = (tabId: string, url: string) => {
    setBrowserNavError(null);
    void hubFetch('/api/browser/tabs/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId, url }),
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          code?: string;
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          setBrowserNavError(formatBrowserNavError(data.code, data.error));
          return;
        }
        setBrowserNavError(null);
        window.setTimeout(() => void refreshBrowserTabsRef.current(), 350);
        window.setTimeout(() => void refreshBrowserTabsRef.current(), 1200);
      })
      .catch(() => {
        setBrowserNavError(t('browser.error.navigateFailed'));
      });
  };

  const handleBrowserReopenClosedTab = () => {
    const lastUrl = closedBrowserUrlsRef.current.pop();
    if (!lastUrl) return;
    void handleBrowserNewTab(lastUrl);
  };

  const handleBrowserHistory = (tabId: string, action: BrowserHistoryAction) => {
    void hubFetch('/api/browser/tabs/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId, action }),
    })
      .then(() => {
        window.setTimeout(() => void refreshBrowserTabsRef.current(), 350);
      })
      .catch(() => null);
  };

  const handleBrowserContextMenuRequest = (req: HostBrowserContextRequest) => {
    const seq = ++browserContextReqSeqRef.current;
    setBrowserContextMenu({
      clientX: req.clientX,
      clientY: req.clientY,
    });
    const tabId = browserActiveTabIdRef.current ?? apiBrowserTabsRef.current[0]?.id ?? '';
    void hubFetch('/api/browser/tabs/context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId, x: req.viewportX, y: req.viewportY }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          data: {
            ok?: boolean;
            linkUrl?: string;
            selectionText?: string;
            isEditable?: boolean;
          } | null,
        ) => {
          if (!data?.ok || browserContextReqSeqRef.current !== seq) return;
          setBrowserContextMenu((prev) =>
            prev
              ? {
                  ...prev,
                  ...(data.linkUrl ? { linkUrl: data.linkUrl } : {}),
                  ...(data.selectionText ? { selectionText: data.selectionText } : {}),
                  isEditable: Boolean(data.isEditable),
                }
              : prev,
          );
        },
      )
      .catch(() => null);
  };

  const activeAgentLabel = agentIdentity?.label?.trim() || '';
  const activeAgentColor = agentIdentity?.color || '';

  const hostBrowserHighlight = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: hostBrowser.isHostBrowserMode,
    browserVisible: hasBrowserWindow && !browserMinimized,
    isAgentControl,
    actionHighlight,
    targetsNonBrowserWayland: Boolean(
      actionHighlight?.windowKey &&
        actionHighlight.windowKey !== HOST_BROWSER_WINDOW_KEY &&
        wlandRef.current?.view.windows().some((v) => v.key === actionHighlight.windowKey),
    ),
    hostBrowserCursor: hostBrowser.cursor,
    agentLabel: activeAgentLabel,
    agentColor: activeAgentColor,
  });

  const livePointerPlacement = (() => {
    if (hostBrowserHighlight && browserViewportRef.current) {
      const vpW = browserViewportRef.current.clientWidth;
      const vpH = browserViewportRef.current.clientHeight;
      const logicalW = hostBrowser.viewport.width > 0 ? hostBrowser.viewport.width : vpW;
      const logicalH = hostBrowser.viewport.height > 0 ? hostBrowser.viewport.height : vpH;
      if (vpW > 0 && vpH > 0 && logicalW > 0 && logicalH > 0) {
        const canvasEl = browserViewportRef.current.querySelector<HTMLCanvasElement>(
          '.hi0-host-browser-canvas',
        );
        const box =
          canvasEl && canvasEl.offsetWidth > 0 && canvasEl.offsetHeight > 0
            ? {
                left: canvasEl.offsetLeft,
                top: canvasEl.offsetTop,
                width: canvasEl.offsetWidth,
                height: canvasEl.offsetHeight,
              }
            : (() => {
                const contained = computeContainedRect(vpW, vpH, logicalW, logicalH);
                return {
                  left: contained.left,
                  top: contained.top,
                  width: contained.width,
                  height: contained.height,
                };
              })();
        return {
          kind: 'browser' as const,
          highlight: hostBrowserHighlight,
          box,
          logicalWin: { x: 0, y: 0, width: logicalW, height: logicalH },
        };
      }
    }

    if (!actionHighlight) return null;
    const stageEl = stageRef.current;
    if (actionHighlight.windowKey === 'stage') {
      const stageW = Math.max(320, stageEl?.clientWidth || stageViewport.width || 1280);
      const stageH = Math.max(240, stageEl?.clientHeight || stageViewport.height || 800);
      return {
        kind: 'stage' as const,
        highlight: actionHighlight,
        box: {
          left: 0,
          top: 0,
          width: stageW,
          height: stageH,
        },
        logicalWin: { x: 0, y: 0, width: 1000, height: 1000 },
      };
    }

    const wl = wlandRef.current;
    const allViewWins = wl ? wl.view.windows() : [];
    const targetKey = actionHighlight.windowKey ?? null;

    if (!stageEl) return null;
    const targetVw =
      (targetKey ? allViewWins.find((v) => v.key === targetKey) : undefined) ??
      allViewWins.find((v) => v.element.style.display !== 'none');
    if (!targetVw) {
      const stageW = Math.max(320, stageEl.clientWidth || stageViewport.width || 1280);
      const stageH = Math.max(240, stageEl.clientHeight || stageViewport.height || 800);
      return {
        kind: 'stage' as const,
        highlight: actionHighlight,
        box: { left: 0, top: 0, width: stageW, height: stageH },
        logicalWin: { x: 0, y: 0, width: stageW, height: stageH },
      };
    }
    const stageRect = stageEl.getBoundingClientRect();
    const winRect = targetVw.element.getBoundingClientRect();
    if (winRect.width <= 0 || winRect.height <= 0) return null;
    const geom = agentWindowGeoms[targetVw.key];
    return {
      kind: 'stage' as const,
      highlight: actionHighlight,
      box: {
        left: Math.round(winRect.left - stageRect.left),
        top: Math.round(winRect.top - stageRect.top),
        width: Math.round(winRect.width),
        height: Math.round(winRect.height),
      },
      logicalWin: geom
        ? { x: geom.x, y: geom.y, width: geom.width, height: geom.height }
        : {
            x: targetVw.element.offsetLeft,
            y: targetVw.element.offsetTop,
            width: targetVw.element.offsetWidth || Math.round(winRect.width),
            height: targetVw.element.offsetHeight || Math.round(winRect.height),
          },
    };
  })();

  const browserViewportOverlay =
    livePointerPlacement?.kind === 'browser' && livePointerPlacement.highlight ? (
      <div
        style={{
          position: 'absolute',
          left: `${livePointerPlacement.box.left}px`,
          top: `${livePointerPlacement.box.top}px`,
          width: `${livePointerPlacement.box.width}px`,
          height: `${livePointerPlacement.box.height}px`,
          pointerEvents: 'none',
          zIndex: 30,
        }}
      >
        <AgentPointerOverlay
          highlight={livePointerPlacement.highlight}
          win={livePointerPlacement.logicalWin}
        />
      </div>
    ) : null;

  const isFullscreenSpatialStage =
    (unifiedSpatialStage && !showBrowserInstallGuide) || isFullscreenCanvasOverview;

  const browserOuterBounds: ViewportObstacleBox = isFullscreenSpatialStage
    ? {
        left: 0,
        top: 0,
        right: Math.max(320, stageViewport.width),
        bottom: Math.max(240, stageViewport.height),
      }
    : browserMaximized
      ? {
          left: MAXIMIZE_SIDE_INSET,
          top: MAXIMIZE_TOP_OFFSET,
          right: Math.max(MAXIMIZE_SIDE_INSET + 200, stageViewport.width - MAXIMIZE_SIDE_INSET),
          bottom: Math.max(MAXIMIZE_TOP_OFFSET + 200, stageViewport.height - DOCK_CLEARANCE),
        }
      : {
          left: browserRect.x,
          top: browserRect.y,
          right: browserRect.x + browserRect.width,
          bottom: browserRect.y + browserRect.height,
        };
  const browserChromeHeight = isFullscreenSpatialStage ? 0 : 44;
  const obstacleSafeInsets = resolveOptimalSafeInsetsForObstacle(
    {
      left: browserOuterBounds.left,
      top: browserOuterBounds.top + browserChromeHeight,
      right: browserOuterBounds.right,
      bottom: browserOuterBounds.bottom,
    },
    floatingObstacleRect,
  );
  const browserCanvasSafeInsets = isFullscreenSpatialStage
    ? {
        ...obstacleSafeInsets,
        top: Math.max(obstacleSafeInsets.top, topStripVisible ? 124 : 84),
        bottom: Math.max(obstacleSafeInsets.bottom, 18),
      }
    : obstacleSafeInsets;

  const hostBrowserViewportSlot =
    hostBrowser.isHostBrowserMode && hasBrowserWindow && !browserMinimized ? (
      <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
        <HostBrowserViewport
          interactive={!isAgentControl}
          clientId={clientId}
          remoteViewport={hostBrowser.viewport}
          reconnectWakeKey={controlState}
          preserveDesktopLayout={!unifiedSpatialStage && effectiveBrowserLayout !== 'single'}
          onStateChange={hostBrowser.handleStateChange}
          onAgentCursor={hostBrowser.handleAgentCursor}
          onConnectionChange={(state) => setHostBrowserConnected(state === 'connected')}
          onInteract={() => {
            setBrowserContextMenu(null);
            focusActiveBrowserSurface();
            requestAnimationFrame(() => publishCurrent());
          }}
          onContextMenuRequest={handleBrowserContextMenuRequest}
        />
      </Suspense>
  ) : undefined;

  const hasOpenWaylandSurfaces =
    (wlandRef.current?.windows() ?? []).length > 0 ||
    apps.some((a) => a.running && a.id !== 'chromium');
  const hideWaylandDisplayPill = shouldHideWaylandStatusPill({
    isHostBrowserMode: hostBrowser.isHostBrowserMode,
    browserVisible: hasBrowserWindow && !browserMinimized,
    hostBrowserConnected,
    hasOpenWaylandSurfaces,
  });

  const { announce } = useLiveAnnouncer();
  const stageStatusNotice = bootstrapIssue || hideWaylandDisplayPill || displayPaused
    ? null
    : systemWaking && !hasEverBeenReady && !(hostBrowser.isHostBrowserMode && hasBrowserWindow && !browserMinimized)
      ? { key: 'waking', text: t('stage.status.waking') }
      : linkStatus === 'error'
        ? {
            key: takenOver ? 'taken-over' : 'disconnected',
            text: takenOver ? t('stage.status.takenOver') : t('stage.status.disconnected'),
          }
        : linkStatus === 'reconnecting'
          ? { key: 'reconnecting', text: t('stage.status.reconnecting') }
          : null;

  const lastStageStatusKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!stageStatusNotice) {
      lastStageStatusKeyRef.current = null;
      return;
    }
    if (lastStageStatusKeyRef.current === stageStatusNotice.key) return;
    lastStageStatusKeyRef.current = stageStatusNotice.key;
    announce(stageStatusNotice.text, {
      politeness: 'polite',
      dedupeKey: `stage-status:${stageStatusNotice.key}`,
      throttleMs: 1200,
    });
  }, [announce, stageStatusNotice?.key, stageStatusNotice?.text]);

  useEffect(() => {
    if (!uploadProgress) return;
    announce(
      t('outputs.upload.uploading', {
        completed: Math.min(uploadProgress.completed + 1, uploadProgress.total),
        total: uploadProgress.total,
      }),
      {
        politeness: 'polite',
        dedupeKey: 'stage-upload',
        throttleMs: 800,
      },
    );
  }, [announce, t, uploadProgress?.completed, uploadProgress?.total]);

  return (
    <div
      className="hi0-live-stage"
      data-file-drag-active={fileDropActive ? 'true' : 'false'}
      data-desktop-home={isHomeDesktop ? 'true' : undefined}
      data-companion-open={companionOpen ? 'true' : undefined}
      data-companion-side={companionSide}
      ref={stageRef}
      onDragEnter={handleStageDragEnter}
      onDragOver={handleStageDragOver}
      onDragLeave={handleStageDragLeave}
      onDrop={handleStageDrop}
      onPointerDown={(ev) => {
        if (
          !unifiedSpatialStage ||
          !shouldRenderBrowserWindow ||
          isAgentControl ||
          ev.button !== 0
        ) {
          return;
        }
        const target = ev.target as HTMLElement | null;
        if (target?.closest('.hi0-browser-win, .hi0-window, .hi0-syswin')) {
          return;
        }
        const totalCards =
          apiBrowserTabs.length +
          (unifiedSpatialStage ? waylandSpatialCards.length : 0) +
          spatialDeliverables.length +
          (hasTaskWindow ? 1 : 0);
        if (effectiveBrowserLayout === 'single' && totalCards >= 2) {
          captureWaylandSnapshots();
          focusedWaylandKeyRef.current = null;
          setFocusedWaylandKey(null);
          browserPreferredLayoutRef.current = 'overview';
          setBrowserPreferredLayout('overview');
          wlandRef.current?.input.blur();
          return;
        }
        parkStageToDesktop();
      }}
    >
      <div
        className="hi0-wland-canvas-host"
        ref={containerRef}
        role="region"
        aria-label={t('stage.canvasAria')}
      />

      {livePointerPlacement?.kind === 'stage' && actionHighlight ? (
        <div
          style={{
            position: 'absolute',
            left: `${livePointerPlacement.box.left}px`,
            top: `${livePointerPlacement.box.top}px`,
            width: `${livePointerPlacement.box.width}px`,
            height: `${livePointerPlacement.box.height}px`,
            pointerEvents: 'none',
            zIndex: 4300,
          }}
        >
          <AgentPointerOverlay highlight={actionHighlight} win={livePointerPlacement.logicalWin} />
        </div>
      ) : null}

      {shouldRenderBrowserWindow &&
      containerReady &&
      containerRef.current
        ? createPortal(
            <SurfaceErrorBoundary
              surfaceName={t('errorBoundary.surfaceBrowser')}
              presentation="overlay"
              resetKey={browserActiveTabId ?? ''}
              onClose={() => closeHostBrowser()}
            >
              <Suspense fallback={<ModalSuspenseFallback />}>
                <Hi0BrowserWindow
                  tabs={hasBrowserWindow && !browserMinimized ? scopedBrowserTabs : []}
                  activeTabId={hasBrowserWindow && !browserMinimized ? scopedBrowserActiveTabId : null}
                  rect={browserRect}
                  maximized={browserMaximized}
                  focused={browserFocused || ((hasSpatialDeliverable || hasTaskWindow) && !nativeFocused)}
                  agentControlActive={isAgentControl}
                  awaitingHuman={controlState === 'AWAITING_HUMAN'}
                  zIndex={browserZIndex}
                  lastDownload={hostBrowser.lastDownload}
                  contextMenu={browserContextMenu}
                  onDismissContextMenu={() => {
                    browserContextReqSeqRef.current += 1;
                    setBrowserContextMenu(null);
                  }}
                  onOpenContextMenu={onOpenContextMenu}
                  viewportRef={browserViewportRef}
                  viewportSlot={hostBrowserViewportSlot}
                  viewportOverlay={browserViewportOverlay}
                  navigationError={browserNavError}
                  onDismissNavigationError={() => setBrowserNavError(null)}
                  unavailableReason={
                    showBrowserInstallGuide && !hostBrowser.isHostBrowserMode
                      ? (hostBrowser.unavailableReason ?? 'no_host_browser')
                      : null
                  }
                  onRetryAvailability={() => {
                    void openHostBrowserRef.current();
                  }}
                  onOpenExternalUrl={onOpenExternalUrl}
                  onFocus={() => {
                    focusActiveBrowserSurface();
                    requestAnimationFrame(() => publishCurrent());
                  }}
                  onRectChange={(next) => {
                    userPositionedBrowserRef.current = true;
                    setBrowserRect(next);
                  }}
                  onToggleMaximize={() => setBrowserMaximized((v) => !v)}
                  onMinimize={() => minimizeHostBrowser()}
                  onCloseAll={() => closeHostBrowser()}
                  onSelectTab={handleBrowserSelectTab}
                  onNewTab={(url) => {
                    void handleBrowserNewTab(url);
                  }}
                  onCloseTab={handleBrowserCloseTab}
                  onReopenClosedTab={handleBrowserReopenClosedTab}
                  onNavigate={handleBrowserNavigate}
                  onHistory={handleBrowserHistory}
                  preferredLayoutMode={browserPreferredLayout}
                  onPreferredLayoutModeChange={setBrowserPreferredLayout}
                  canvasSafeInsets={browserCanvasSafeInsets}
                  highlightedSourceUrl={highlightedSourceUrl}
                  spatialDeliverable={spatialDeliverable}
                  spatialDeliverables={spatialDeliverables}
                  spatialTaskWindow={spatialTaskWindow}
                  onDismissSpatialDeliverable={(outputId) => {
                    dismissSpatialDeliverable(outputId);
                  }}
                  onOpenDeliverableSourceUrl={(url) => {
                    void openHostBrowserRef.current(url);
                  }}
                  waylandCards={unifiedSpatialStage ? waylandSpatialCards : []}
                  focusedWaylandKey={unifiedSpatialStage ? focusedWaylandKey : null}
                  spatialStageMode={unifiedSpatialStage}
                  onFocusWaylandCard={(key) => {
                    focusedWaylandKeyRef.current = key;
                    setFocusedWaylandKey(key);
                    browserPreferredLayoutRef.current = 'single';
                    setBrowserPreferredLayout('single');
                    const wlNow = wlandRef.current;
                    const live = wlNow?.windows().find((w) => w.key === key);
                    if (live) {
                      live.setVisible(true);
                      if (live.minimized) live.restore();
                      live.raise();
                    }
                    requestAnimationFrame(() => publishCurrent());
                  }}
                  onCloseWaylandCard={(key) => {
                    const wlNow = wlandRef.current;
                    wlNow?.windows().find((w) => w.key === key)?.close();
                  }}
                  onExitWaylandFocusToOverview={() => {
                    captureWaylandSnapshots();
                    focusedWaylandKeyRef.current = null;
                    setFocusedWaylandKey(null);
                    wlandRef.current?.input.blur();
                  }}
                  onParkToDesktop={unifiedSpatialStage ? () => parkStageToDesktop() : undefined}
                  onWaylandProjectionChange={applyWaylandCanvasProjection}
                />
              </Suspense>
            </SurfaceErrorBoundary>,
            containerRef.current,
          )
        : null}

      {snapPreviewRect
        ? createPortal(
            <div
              className="hi0-snap-preview"
              aria-hidden="true"
              style={{
                left: `${snapPreviewRect.x}px`,
                top: `${snapPreviewRect.y}px`,
                width: `${snapPreviewRect.width}px`,
                height: `${snapPreviewRect.height}px`,
              }}
            />,
            document.body,
          )
        : null}

      {bootstrapIssue && (!hasEverBeenReady || !isAgentControl) ? (() => {
          const isMissingCli = bootstrapIssue.phase === 'need_container_cli';
          const isWslMissingCli = isMissingCli && bootstrapIssue.runtimeEngine === 'wsl2';
          const isSpaceConflict = Boolean(
            bootstrapIssue.error?.includes('SPACE_DIR_NOT_EMPTY') ||
              bootstrapIssue.error?.includes('SPACE_DIR_FORBIDDEN'),
          );
          const message = isWslMissingCli
            ? stageWsl.diagnosticText ||
              (stageWsl.needsReboot ? t('onboarding.os.wslReboot') : t('onboarding.os.wslDesc'))
            : isMissingCli
              ? t('stage.status.needContainerCli')
              : isSpaceConflict
                ? t('stage.status.spaceConflict')
                : t('stage.status.wakeFailed');
          return (
            <div className="hi0-stage-pill hi0-stage-pill--action" role="alert">
              <span
                className={`hi0-pill-dot ${isMissingCli ? 'hi0-pill-dot--warn' : 'hi0-pill-dot--error'}`}
                aria-hidden="true"
              />
              <span>{message}</span>
              {isSpaceConflict && onChooseSpaceFolder ? (
                <button
                  type="button"
                  className="hi0-pill-retry hi0-pill-retry--primary"
                  onClick={onChooseSpaceFolder}
                >
                  {t('stage.status.chooseFolder')}
                </button>
              ) : null}
              {isMissingCli && bootstrapIssue.runtimeEngine === 'apple-container' ? (() => {
                const busy =
                  stageAppleInst?.phase === 'downloading' || stageAppleInst?.phase === 'verifying';
                const label =
                  stageAppleInst?.phase === 'downloading'
                    ? t('stage.status.downloadingEngine', { percent: stageAppleInst.percent })
                    : stageAppleInst?.phase === 'verifying'
                      ? t('stage.status.verifyingEngine')
                      : stageAppleInst?.phase === 'opened'
                        ? t('stage.status.installerOpened')
                        : t('stage.status.downloadContainer');
                return (
                  <button
                    type="button"
                    className="hi0-pill-retry hi0-pill-retry--primary"
                    disabled={busy}
                    onClick={() => {
                      void hubFetch('/api/system/bootstrap/install-apple-container', { method: 'POST' })
                        .then((r) =>
                          r.json() as Promise<{
                            ok?: boolean;
                            installer?: {
                              phase: 'idle' | 'downloading' | 'verifying' | 'opened' | 'error';
                              percent: number;
                            };
                          }>,
                        )
                        .then((data) => {
                          if (data.ok && data.installer) setStageAppleInst(data.installer);
                        })
                        .catch(() => {
                          if (bootstrapIssue.containerDownloadUrl && onOpenExternalUrl) {
                            onOpenExternalUrl(bootstrapIssue.containerDownloadUrl);
                          }
                        });
                    }}
                  >
                    {label}
                  </button>
                );
              })() : isWslMissingCli ? (
                stageWsl.needsReboot ? null : (() => {
                  const label =
                    stageWsl.phase === 'downloading'
                      ? t('stage.status.downloadingEngine', { percent: stageWsl.percent })
                      : stageWsl.phase === 'verifying'
                        ? t('stage.status.verifyingEngine')
                        : stageWsl.phase === 'installing' || stageWsl.busy
                          ? t('onboarding.os.wslInstalling')
                          : t('onboarding.os.wslBtn');
                  return (
                    <button
                      type="button"
                      className="hi0-pill-retry hi0-pill-retry--primary"
                      disabled={stageWsl.busy}
                      onClick={() => void stageWsl.startInstall()}
                    >
                      {label}
                    </button>
                  );
                })()
              ) : isMissingCli && bootstrapIssue.containerDownloadUrl && onOpenExternalUrl ? (
                <button
                  type="button"
                  className="hi0-pill-retry hi0-pill-retry--primary"
                  onClick={() => onOpenExternalUrl(bootstrapIssue.containerDownloadUrl!)}
                >
                  {t('stage.status.downloadContainer')}
                </button>
              ) : null}
              {onRetryBootstrap ? (
                <button
                  type="button"
                  className={
                    isWslMissingCli && stageWsl.needsReboot
                      ? 'hi0-pill-retry hi0-pill-retry--primary'
                      : 'hi0-pill-retry'
                  }
                  disabled={retryingBootstrap}
                  onClick={() => {
                    if (isWslMissingCli) stageWsl.clearError();
                    onRetryBootstrap();
                  }}
                >
                  {isWslMissingCli && stageWsl.needsReboot
                    ? t('onboarding.os.engineRecheck')
                    : t('stage.status.retry')}
                </button>
              ) : null}
            </div>
          );
        })() : systemWaking && !hasEverBeenReady && !hideWaylandDisplayPill && !(hostBrowser.isHostBrowserMode && hasBrowserWindow && !browserMinimized) ? (
          <div className="hi0-stage-pill">
            <span className="hi0-pill-dot" />
            <span>{t('stage.status.waking')}</span>
          </div>
      ) : linkStatus === 'error' && !hideWaylandDisplayPill && !displayPaused ? (
        <div className="hi0-stage-pill hi0-stage-pill--action">
          <span>{takenOver ? t('stage.status.takenOver') : t('stage.status.disconnected')}</span>
          <button
            type="button"
            className="hi0-pill-retry"
            onClick={() => {
              retryCountRef.current = 0;
              setTakenOver(false);
              setReconnectTick((n) => n + 1);
            }}
          >
            {t('stage.status.reconnect')}
          </button>
        </div>
      ) : linkStatus === 'reconnecting' && !hideWaylandDisplayPill && !displayPaused ? (
        <div className="hi0-stage-pill">
          <span className="hi0-pill-dot" />
          <span>{t('stage.status.reconnecting')}</span>
        </div>
      ) : null}

      {uploadProgress ? (
        <div className="hi0-stage-pill hi0-stage-upload-pill">
          <Upload size={13} aria-hidden="true" />
          <span>
            {t('outputs.upload.uploading', {
              completed: Math.min(uploadProgress.completed + 1, uploadProgress.total),
              total: uploadProgress.total,
            })}
          </span>
        </div>
      ) : null}

      {fileDropActive ? (
        <div className="hi0-stage-dropzone" role="region" aria-label={t('outputs.upload.dropTitle')}>
          <div className="hi0-stage-dropzone__card">
            <div className="hi0-stage-dropzone__icon" aria-hidden="true">
              <Upload size={22} strokeWidth={1.9} />
            </div>
            <div className="hi0-stage-dropzone__title">{t('outputs.upload.dropTitle')}</div>
            <div className="hi0-stage-dropzone__dest">{t('outputs.upload.dropSubtitle')}</div>
          </div>
        </div>
      ) : null}
    </div>
  );
});
