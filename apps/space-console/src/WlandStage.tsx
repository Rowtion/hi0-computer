import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Hand,
  PanelLeft,
  PanelRight,
  Pin,
} from 'lucide-react';
import {
  createWland,
  createWsLink,
  ROLE_TOPLEVEL,
  type ViewWindow,
  type WindowEntry,
  type Wland,
} from 'wland/client';
import wasmUrl from 'wland/wland.wasm?url';
import type { ControlState } from '@hi0/protocol';
import type { LiveActivityHighlight } from './types/activity';
import { AgentPointerOverlay } from './components/AgentPointerOverlay';
import { renderFirstPartyTitlebarIconSvg } from './AppIcon';
import {
  resolveWindowAppBadge,
  type GuestAppInfo,
} from './app-catalog';
import {
  computeAgentStageWindowFits,
  computeSnapRect,
  LAYOUT_INSETS,
  type AgentStageWindowInput,
  type SnapSide,
  type ViewportSize,
  type WindowRect,
} from './window-layout';
import {
  Hi0BrowserWindow,
  isNewTabBrowserUrl,
  type BrowserContextMenuState,
  type BrowserFindResult,
  type BrowserHistoryAction,
  type BrowserRect,
  type BrowserTabItem,
} from './components/Hi0BrowserWindow';
import {
  computeContainedRect,
  createHostBrowserWindowEntry,
  HOST_BROWSER_HIDDEN_SLEEP_MS,
  HostBrowserViewport,
  reconcileHostBrowserTabs,
  resolveHostBrowserPointerHighlight,
  resolveHostBrowserSurfaceHandoff,
  shouldHideWaylandStatusPill,
  shouldSleepHostBrowserStream,
  useHostBrowserController,
  type HostBrowserActiveSurface,
  type HostBrowserContextRequest,
} from './components/HostBrowserViewport';
import { t, useI18n } from './i18n';
import { appendViewerTokenToUrl, getMcpViewerToken, hubFetch } from './lib/hub-auth';

export type RuntimeAppId = string;

export interface RendererStats {
  webgl: number;
  canvas2d: number;
}

export interface CapsuleActionPayload {
  key: string;
  appId: string;
  title: string;
  mode: 'takeover';
}

export interface AgentStageIdentity {
  label: string;
  color: string;
  actionSummary?: string;
  working: boolean;
}

export interface AgentStageStepSummary {
  id: string;
  userLabel: string;
  userColor: string;
  summary: string;
  status: string;
  elapsedMs?: number;
}

export interface StageBootstrapIssue {
  phase: 'error' | 'need_container_cli';
  runtimeEngine?: 'apple-container' | 'wsl2' | 'docker' | 'podman';
  error: string | null;
  errorCode: string | null;
  containerDownloadUrl?: string;
}

export interface WlandStageProps {
  waylandReady: boolean;
  controlState: ControlState;
  clientId?: string;
  bootstrapIssue?: StageBootstrapIssue | null;
  retryingBootstrap?: boolean;
  onRetryBootstrap?: () => void;
  onChooseSpaceFolder?: () => void;
  onOpenExternalUrl?: (url: string) => void;
  apps?: readonly GuestAppInfo[];
  agentIdentity?: AgentStageIdentity | null;
  agentRecentSteps?: readonly AgentStageStepSummary[];
  actionHighlight?: LiveActivityHighlight | null;
  nativeFocused?: boolean;
  allocateWindowZ?: () => number;
  getTopWindowZ?: () => number;
  onWaylandWindowFocus?: () => void;
  onCapsuleAction?: (payload: CapsuleActionPayload) => void;
  onWlandReady?: (wl: Wland | null) => void;
  onWindowsChange?: (windows: WindowEntry[], stats: RendererStats) => void;
  onHostBrowserOpenReady?: (openHostBrowser: (() => Promise<boolean>) | null) => void;
}

type DragSnapZone = 'left' | 'right' | 'maximize' | null;

interface OpenCapsuleState {
  key: string;
  appId: string;
  title: string;
  x: number;
  y: number;
  maximized: boolean;
  fullscreen: boolean;
  pinned: boolean;
}

interface AgentWindowGeometry {
  key: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const TITLEBAR_HEIGHT = 34;
const DOCK_CLEARANCE = 96;
const MAXIMIZE_TOP_OFFSET = 60;
const MAXIMIZE_SIDE_INSET = 12;
const BROWSER_CAPSULE_KEY = '__hi0_browser__';

type WaylandStageSyncCallback = (info: {
  visibleWaylandCount: number;
  waylandWindowZIndices: number[];
  waylandActivatedInAgentControl: boolean;
}) => void;

interface WindowZCoordinator {
  windowZMap: Map<string, number>;
  nativeFocused: boolean;
  raiseKey: (key: string, el?: HTMLElement | null, pinned?: boolean, notifyFocus?: boolean) => number;
  getOrAssignKey: (key: string, notifyIfNew?: boolean) => number;
  effectiveZ: (baseZ: number, pinned: boolean) => number;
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

function syncStageBounds(wl: Wland, host: HTMLElement | null): void {
  const vp = getStageViewport(host);
  const w = Math.max(320, Math.round(vp.width));
  const h = Math.max(240, Math.round(vp.height));
  const workW = Math.max(320, w - MAXIMIZE_SIDE_INSET * 2);
  const workH = Math.max(200, h - MAXIMIZE_TOP_OFFSET - DOCK_CLEARANCE);
  const decoratedWorkH = Math.max(200, workH - TITLEBAR_HEIGHT);
  // Hi0 wraps EVERY non-fullscreen window (both SSD and GTK/Electron CSD) with a 34px server titlebar,
  // so both client-side and decorated bounds must use decoratedWorkH to stay cleanly above the bottom Dock.
  wl.engine.setBounds(workW, decoratedWorkH, workW, decoratedWorkH);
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
  kind: 'minimize' | 'maximize' | 'restore' | 'fullscreen' | 'close',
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

  if (kind === 'minimize') {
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
  onToggleCapsule: (key: string, anchor: DOMRect) => void,
  onDragSnapChange: (zone: DragSnapZone) => void,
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

  if (!isAgentReadOnly) {
    if (hasChrome && viewWin.maximized) {
      wl.engine.setWindowPosition(
        viewWin.conn,
        viewWin.surface,
        MAXIMIZE_SIDE_INSET,
        MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT,
      );
    } else if (hasChrome && !viewWin.maximized) {
      const minContentTop = MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT;
      const rawTop = parseFloat(el.style.top);
      if (Number.isFinite(rawTop) && rawTop < minContentTop) {
        el.style.top = `${minContentTop}px`;
        const x = parseFloat(el.style.left);
        if (Number.isFinite(x)) {
          wl.engine.setWindowPosition(viewWin.conn, viewWin.surface, x, minContentTop);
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

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'hi0-win-pill';
    pill.setAttribute('aria-label', t('stage.capsule.aria'));
    pill.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
    });
    pill.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const current = wl.windows().find((w) => w.key === viewWin.key);
      current?.raise();
      onToggleCapsule(viewWin.key, pill.getBoundingClientRect());
    });

    const controls = document.createElement('div');
    controls.className = 'hi0-win-controls';

    const makeBtn = (kind: 'minimize' | 'maximize' | 'close', label: string) => {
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

    controls.append(minBtn, maxBtn, closeBtn);
    bar.append(brand, pill, controls);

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
      const pointerId = ev.pointerId;
      let activeSnapZone: DragSnapZone = null;
      bar!.setPointerCapture(pointerId);

      const onMove = (mv: PointerEvent) => {
        if (mv.pointerId !== pointerId) return;
        const minContentTop = MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT;
        const maxLeft = host ? Math.max(0, host.clientWidth - 80) : startLeft + mv.clientX - startX;
        const maxTop = host ? Math.max(minContentTop, host.clientHeight - 40) : startTop + mv.clientY - startY;
        const nextLeft = Math.min(Math.max(startLeft + mv.clientX - startX, 80 - el.offsetWidth), maxLeft);
        const nextTop = Math.min(Math.max(startTop + mv.clientY - startY, minContentTop), maxTop);
        el.style.left = `${nextLeft}px`;
        el.style.top = `${nextTop}px`;
        wl.engine.setWindowPosition(viewWin.conn, viewWin.surface, nextLeft, nextTop);

        const vw = host?.clientWidth || window.innerWidth;
        const nextZone: DragSnapZone =
          mv.clientX <= 18
            ? 'left'
            : mv.clientX >= vw - 18
              ? 'right'
              : mv.clientY <= 12
                ? 'maximize'
                : null;
        if (nextZone !== activeSnapZone) {
          activeSnapZone = nextZone;
          onDragSnapChange(nextZone);
        }
      };

      const onUp = (up: PointerEvent) => {
        if (up.pointerId !== pointerId) return;
        bar!.removeEventListener('pointermove', onMove);
        bar!.removeEventListener('pointerup', onUp);
        bar!.removeEventListener('pointercancel', onUp);
        try {
          bar!.releasePointerCapture(pointerId);
        } catch {
          // Ignore
        }
        const finalZone = activeSnapZone;
        activeSnapZone = null;
        onDragSnapChange(null);
        if (finalZone === 'left' || finalZone === 'right') {
          onSnapKey(viewWin.key, finalZone);
        } else if (finalZone === 'maximize') {
          applyMaximizeToggle(true);
        }
      };

      bar!.addEventListener('pointermove', onMove);
      bar!.addEventListener('pointerup', onUp);
      bar!.addEventListener('pointercancel', onUp);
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
  const pillBtn = bar.querySelector<HTMLButtonElement>('.hi0-win-pill');
  if (pillBtn) {
    const capsuleLabel = t('stage.capsule.aria');
    pillBtn.setAttribute('aria-label', capsuleLabel);
    pillBtn.title = capsuleLabel;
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

function syncAllWindows(
  wl: Wland,
  apps: readonly GuestAppInfo[],
  controlState: ControlState,
  hiddenKeys: Set<string>,
  pinnedKeys: Set<string>,
  knownKeys: Set<string>,
  initializedKnownKeys: { current: boolean },
  lastFocusedRef: { current: string | null },
  pendingSnaps: Map<string, SnapSide>,
  hostEl: HTMLElement | null,
  onNotify: () => void,
  onToggleCapsule: (key: string, anchor: DOMRect) => void,
  onDragSnapChange: (zone: DragSnapZone) => void,
  zCoord: WindowZCoordinator,
  onWaylandStageSync?: WaylandStageSyncCallback,
): WindowEntry[] {
  const entries = wl.windows();
  const activeKeys = new Set(entries.map((e) => e.key));
  for (const key of hiddenKeys) {
    if (!activeKeys.has(key)) hiddenKeys.delete(key);
  }
  for (const key of knownKeys) {
    if (!activeKeys.has(key)) knownKeys.delete(key);
  }
  for (const key of pinnedKeys) {
    if (!activeKeys.has(key)) pinnedKeys.delete(key);
  }
  for (const key of pendingSnaps.keys()) {
    if (!activeKeys.has(key)) pendingSnaps.delete(key);
  }
  for (const key of zCoord.windowZMap.keys()) {
    if (key !== BROWSER_CAPSULE_KEY && !activeKeys.has(key)) {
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

  if (initializedKnownKeys.current && controlState !== 'AGENT_CONTROL') {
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
      zCoord.raiseKey(key, vw?.element ?? null, pinnedKeys.has(key), true);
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
    const raw = entries.find((e) => e.key === vw.key);
    if (hostEl && vw.element.parentElement !== hostEl) {
      hostEl.appendChild(vw.element);
    }

    const isHidden = Boolean(raw?.minimized) || hiddenKeys.has(vw.key);
    const isFocused =
      !zCoord.nativeFocused &&
      !isHidden &&
      (Boolean(raw?.focused) || (!anyFocused && vw.key === lastFocusedRef.current));
    const isPinned = pinnedKeys.has(vw.key);
    const baseZ = zCoord.getOrAssignKey(vw.key, wasInitialized && !isHidden);
    const effectiveZ = zCoord.effectiveZ(baseZ, isPinned);
    zCoord.bindPointerRaise(vw);
    attachWindowDecorations(
      wl,
      vw,
      apps,
      minimizeKey,
      (k) => restoreKey(k, false),
      snapKey,
      onToggleCapsule,
      onDragSnapChange,
      isAgentReadOnly,
    );
    vw.element.style.zIndex = String(effectiveZ);
    vw.element.style.display = isHidden ? 'none' : '';
    vw.element.dataset.minimized = String(isHidden);
    vw.element.dataset.focused = String(isFocused);
    vw.element.dataset.pinned = String(isPinned);
    vw.element.dataset.controlState = controlState;
    vw.element.dataset.agentActive = 'false';
    vw.element.dataset.agentBusy = 'false';
    standaloneWindows.push({ vw, isHidden, isFocused, effectiveZ });
  }

  // Uniformly fit all visible standalone Wayland windows during read-only AGENT_CONTROL
  // using their combined visual bounding box so split-screen left/right layouts never collapse.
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

export function WlandStage({
  waylandReady,
  controlState,
  clientId = 'local-console',
  bootstrapIssue = null,
  retryingBootstrap = false,
  onRetryBootstrap,
  onChooseSpaceFolder,
  onOpenExternalUrl,
  apps = [],
  agentIdentity = null,
  agentRecentSteps = [],
  actionHighlight = null,
  nativeFocused = false,
  allocateWindowZ,
  getTopWindowZ,
  onWaylandWindowFocus,
  onCapsuleAction,
  onWlandReady,
  onWindowsChange,
  onHostBrowserOpenReady,
}: WlandStageProps) {
  const { t, locale } = useI18n();
  const [stageAppleInst, setStageAppleInst] = useState<{
    phase: 'idle' | 'downloading' | 'verifying' | 'opened' | 'error';
    percent: number;
  } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const wlandRef = useRef<Wland | null>(null);
  const appsRef = useRef<readonly GuestAppInfo[]>(apps);
  const hiddenKeysRef = useRef<Set<string>>(new Set());
  const pinnedKeysRef = useRef<Set<string>>(new Set());
  const knownKeysRef = useRef<Set<string>>(new Set());
  const initializedKnownKeysRef = useRef(false);
  const pendingSnapsRef = useRef<Map<string, SnapSide>>(new Map());
  const lastFocusedRef = useRef<string | null>(null);
  const windowZMapRef = useRef<Map<string, number>>(new Map());
  const localZFallbackRef = useRef(100);
  const onWindowsChangeRef = useRef(onWindowsChange);
  const onWlandReadyRef = useRef(onWlandReady);
  const onCapsuleActionRef = useRef(onCapsuleAction);
  const controlStateRef = useRef<ControlState>(controlState);
  const nativeFocusedRef = useRef(nativeFocused);
  const allocateWindowZRef = useRef(allocateWindowZ);
  const getTopWindowZRef = useRef(getTopWindowZ);
  const onWaylandWindowFocusRef = useRef(onWaylandWindowFocus);
  const windowReportTimerRef = useRef<number | null>(null);
  const lastReportedWindowsJsonRef = useRef<string>('');
  const capsuleRef = useRef<HTMLDivElement>(null);
  const onHostBrowserOpenReadyRef = useRef(onHostBrowserOpenReady);
  onHostBrowserOpenReadyRef.current = onHostBrowserOpenReady;
  const [containerReady, setContainerReady] = useState(false);
  const [hostBrowserConnected, setHostBrowserConnected] = useState(false);

  useEffect(() => {
    if (containerRef.current) setContainerReady(true);
  }, []);

  appsRef.current = apps;
  onWindowsChangeRef.current = onWindowsChange;
  onWlandReadyRef.current = onWlandReady;
  onCapsuleActionRef.current = onCapsuleAction;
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
    localZFallbackRef.current = localZFallbackRef.current >= 3090 ? 101 : localZFallbackRef.current + 1;
    return localZFallbackRef.current;
  };
  const topZ = (): number => getTopWindowZRef.current?.() ?? localZFallbackRef.current;
  const effectiveWindowZ = (baseZ: number, pinned: boolean): number =>
    pinned ? 3200 + (baseZ % 600) : baseZ;

  const raiseWindowKey = (
    key: string,
    el?: HTMLElement | null,
    pinned = false,
    notifyFocus = true,
  ): number => {
    const existing = windowZMapRef.current.get(key);
    let nextZ = existing;
    if (nextZ === undefined || nextZ !== topZ() || nativeFocusedRef.current) {
      nextZ = allocZ();
      windowZMapRef.current.set(key, nextZ);
    }
    if (el) {
      el.style.zIndex = String(effectiveWindowZ(nextZ, pinned));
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
    const nextZ = preserveNativeFocus ? Math.max(100, topZ() - 1) : allocZ();
    windowZMapRef.current.set(key, nextZ);
    if (notifyIfNew && !preserveNativeFocus) {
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
        setBrowserFocused(false);
        browserFocusedRef.current = false;
        raiseWindowKey(vw.key, vw.element, pinnedKeysRef.current.has(vw.key), true);
      },
      true,
    );
  };

  const buildZCoordinator = (): WindowZCoordinator => ({
    windowZMap: windowZMapRef.current,
    nativeFocused: nativeFocusedRef.current,
    raiseKey: raiseWindowKey,
    getOrAssignKey: getOrAssignWindowKey,
    effectiveZ: effectiveWindowZ,
    bindPointerRaise,
  });

  const [hasEverBeenReady, setHasEverBeenReady] = useState(waylandReady);
  const [linkStatus, setLinkStatus] = useState<'connecting' | 'synced' | 'reconnecting' | 'error'>(
    'connecting',
  );
  const [takenOver, setTakenOver] = useState(false);
  const [reconnectTick, setReconnectTick] = useState(0);
  const retryCountRef = useRef(0);
  const [openCapsule, setOpenCapsule] = useState<OpenCapsuleState | null>(null);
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
    try {
      return sessionStorage.getItem('hi0.browser.minimized') === '1';
    } catch {
      return false;
    }
  });
  const [browserMaximized, setBrowserMaximized] = useState(false);
  const [browserPinned, setBrowserPinned] = useState(false);
  const [browserFocused, setBrowserFocused] = useState(true);
  const [browserZIndex, setBrowserZIndex] = useState(100);
  const userPositionedBrowserRef = useRef(false);
  const computeDefaultBrowserRect = (vw: number, vh: number, isMcpPane: boolean): BrowserRect => {
    const safeW = vw >= 200 ? vw : 1280;
    const safeH = vh >= 200 ? vh : 800;
    const pad = isMcpPane || safeW < 960 ? 14 : 24;
    const top = MAXIMIZE_TOP_OFFSET;
    const bottomReserve = isMcpPane ? 86 : DOCK_CLEARANCE;
    const availW = Math.max(320, safeW - pad * 2);
    const availH = Math.max(320, safeH - top - bottomReserve);
    const w = isMcpPane ? Math.min(1280, availW) : Math.min(1160, Math.max(680, Math.min(availW, Math.round(safeW * 0.88))));
    const h = isMcpPane ? availH : Math.min(740, availH);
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
  const browserPinnedRef = useRef(browserPinned);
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
  browserPinnedRef.current = browserPinned;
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
        windowZMapRef.current.delete(BROWSER_CAPSULE_KEY);
      }
    } else if (becameNonEmpty) {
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
          BROWSER_CAPSULE_KEY,
          null,
          browserPinnedRef.current,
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
    // Outside AGENT_CONTROL, only apply explicit activeSurface transitions so we never fight manual Dock clicks.
    if (!isAgent && !opts?.changed && !opts?.waylandActivatedInAgentControl) {
      return;
    }

    let visibleWaylandCount = opts?.visibleWaylandCount;
    let waylandWindowZIndices = opts?.waylandWindowZIndices;
    if (visibleWaylandCount === undefined || waylandWindowZIndices === undefined) {
      const wl = wlandRef.current;
      const visibleStandalone = (wl?.windows() ?? []).filter(
        (w) => !w.minimized && !hiddenKeysRef.current.has(w.key),
      );
      visibleWaylandCount = visibleStandalone.length;
      waylandWindowZIndices = visibleStandalone.map((w) =>
        effectiveWindowZ(windowZMapRef.current.get(w.key) ?? 100, pinnedKeysRef.current.has(w.key)),
      );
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
      if (browserFocusedRef.current !== decision.nextFocused) {
        browserFocusedRef.current = decision.nextFocused;
        setBrowserFocused(decision.nextFocused);
        changedAny = true;
      }
      if (
        decision.loweredZIndex !== undefined &&
        browserZIndexRef.current > decision.loweredZIndex
      ) {
        windowZMapRef.current.set(BROWSER_CAPSULE_KEY, decision.loweredZIndex);
        browserZIndexRef.current = decision.loweredZIndex;
        setBrowserZIndex(decision.loweredZIndex);
        changedAny = true;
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
      const unpinnedWaylandZs = waylandWindowZIndices.filter((z) => z < 3200);
      const maxUnpinnedWaylandZ =
        unpinnedWaylandZs.length > 0 ? Math.max(...unpinnedWaylandZs) : 0;
      const currentAssignedZ = windowZMapRef.current.get(BROWSER_CAPSULE_KEY);
      const needsRaise =
        currentAssignedZ === undefined ||
        browserZIndexRef.current <= maxUnpinnedWaylandZ ||
        currentAssignedZ !== topZ();
      if (needsRaise) {
        const nextZ = raiseWindowKey(
          BROWSER_CAPSULE_KEY,
          null,
          browserPinnedRef.current,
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
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        backend?: string;
        activeTabId?: string | null;
        tabs?: BrowserTabItem[];
      };
      if (data.backend === 'host-cdp') {
        hostBrowser.markHostBrowserMode();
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
    const nextZ = raiseWindowKey(BROWSER_CAPSULE_KEY, null, browserPinnedRef.current, true);
    setBrowserZIndex(nextZ);
    browserZIndexRef.current = nextZ;
    setBrowserFocused(true);
    browserFocusedRef.current = true;
    wlandRef.current?.input.blur();
  };

  const restoreHostBrowser = () => {
    setBrowserMinimized(false);
    browserMinimizedRef.current = false;
    try {
      sessionStorage.removeItem('hi0.browser.minimized');
    } catch {
      // Ignore
    }
    focusActiveBrowserSurface();
    requestAnimationFrame(() => publishCurrent());
  };

  const minimizeHostBrowser = () => {
    setBrowserMinimized(true);
    browserMinimizedRef.current = true;
    try {
      sessionStorage.setItem('hi0.browser.minimized', '1');
    } catch {
      // Ignore
    }
    setBrowserFocused(false);
    browserFocusedRef.current = false;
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
      windowZMapRef.current.delete(BROWSER_CAPSULE_KEY);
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
    try {
      sessionStorage.removeItem('hi0.browser.minimized');
    } catch {
      // Ignore
    }
    showBrowserInstallGuideRef.current = false;
    setShowBrowserInstallGuide(false);
    setBrowserNavError(null);
    setApiBrowserTabs([]);
    apiBrowserTabsRef.current = [];
    setBrowserActiveTabId(null);
    setBrowserMinimized(false);
    setBrowserFocused(false);
    browserFocusedRef.current = false;
    browserMinimizedRef.current = false;
    browserActiveTabIdRef.current = null;
    windowZMapRef.current.delete(BROWSER_CAPSULE_KEY);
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
        const isHostEntry = w.key === BROWSER_CAPSULE_KEY && !el;
        const bRect = browserRectRef.current;
        return {
          key: w.key,
          appId: w.appId,
          title: w.title,
          focused: w.focused,
          minimized: w.minimized,
          maximized: w.maximized,
          fullscreen: w.fullscreen,
          pinned: w.key === BROWSER_CAPSULE_KEY ? browserPinnedRef.current : pinnedKeysRef.current.has(w.key),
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

  const handleToggleCapsuleRef = useRef<(key: string, anchor: DOMRect) => void>(() => {});
  handleToggleCapsuleRef.current = (key: string, anchor: DOMRect) => {
    setOpenCapsule((prev) => {
      if (prev?.key === key) return null;
      if (key === BROWSER_CAPSULE_KEY) {
        return {
          key: BROWSER_CAPSULE_KEY,
          appId: 'chromium',
          title: 'Chromium',
          x: anchor.left + anchor.width / 2,
          y: anchor.bottom + 6,
          maximized: browserMaximizedRef.current,
          fullscreen: false,
          pinned: browserPinnedRef.current,
        };
      }
      const wl = wlandRef.current;
      const win = wl?.windows().find((w) => w.key === key);
      if (!win) return null;
      return {
        key,
        appId: win.appId,
        title: win.title || win.appId || 'Window',
        x: anchor.left + anchor.width / 2,
        y: anchor.bottom + 6,
        maximized: win.maximized,
        fullscreen: win.fullscreen,
        pinned: pinnedKeysRef.current.has(key),
      };
    });
  };

  const toggleCapsuleStable = useRef((key: string, anchor: DOMRect) => {
    handleToggleCapsuleRef.current(key, anchor);
  }).current;

  const setDragSnapStable = useRef((zone: DragSnapZone) => {
    setDragSnapZone(zone);
  }).current;

  const withHostBrowserWindowEntry = (entries: WindowEntry[]): WindowEntry[] => {
    const hasTabs = hostBrowser.isHostBrowserModeRef.current && apiBrowserTabsRef.current.length > 0;
    const hasGuide = showBrowserInstallGuideRef.current && !hostBrowser.isHostBrowserModeRef.current;
    if (!hasTabs && !hasGuide) {
      return entries;
    }
    if (entries.some((e) => e.key === BROWSER_CAPSULE_KEY)) {
      return entries;
    }
    const activeTab =
      apiBrowserTabsRef.current.find((tab) => tab.id === browserActiveTabIdRef.current) ??
      apiBrowserTabsRef.current[0];
    const hidden = browserMinimizedRef.current;
    return [
      ...entries,
      createHostBrowserWindowEntry({
        key: BROWSER_CAPSULE_KEY,
        title: activeTab?.title || 'Chromium',
        focused: !hidden && browserFocusedRef.current && !nativeFocusedRef.current,
        maximized: browserMaximizedRef.current,
        minimized: hidden,
        onRestore: () => restoreHostBrowser(),
        onMinimize: () => minimizeHostBrowser(),
        onClose: () => closeHostBrowser(),
        onSetMaximized: (maximized) => setBrowserMaximized(maximized),
      }),
    ];
  };

  const publishCurrent = () => {
    const wl = wlandRef.current;
    if (!wl) {
      const list = withHostBrowserWindowEntry([]);
      setLiveSurfaceCount(list.length);
      onWindowsChangeRef.current?.(list, { webgl: 0, canvas2d: 0 });
      reportWindowsToHub(list);
      return;
    }
    const list = withHostBrowserWindowEntry(
      syncAllWindows(
        wl,
        appsRef.current,
        controlStateRef.current,
        hiddenKeysRef.current,
        pinnedKeysRef.current,
        knownKeysRef.current,
        initializedKnownKeysRef,
        lastFocusedRef,
        pendingSnapsRef.current,
        containerRef.current,
        publishCurrent,
        toggleCapsuleStable,
        setDragSnapStable,
        buildZCoordinator(),
        handleWaylandStageSync,
      ),
    );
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
    if (!openCapsule) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (capsuleRef.current && target && capsuleRef.current.contains(target)) return;
      if (target?.closest('.hi0-win-pill, .hi0-browser-brand-btn')) return;
      setOpenCapsule(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setOpenCapsule(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [openCapsule]);

  useEffect(() => {
    if (waylandReady) {
      setHasEverBeenReady(true);
    }
  }, [waylandReady]);

  useEffect(() => {
    publishCurrent();
  }, [apps, controlState, locale]);

  const isAgentControl = controlState === 'AGENT_CONTROL';
  isAgentControlRef.current = isAgentControl;
  const wasAgentControlRef = useRef(false);
  const [liveSurfaceCount, setLiveSurfaceCount] = useState(0);
  const [agentWindowGeoms, setAgentWindowGeoms] = useState<Record<string, AgentWindowGeometry>>({});
  const agentGeomFetchedKeyRef = useRef<string | null>(null);
  const [stageViewport, setStageViewport] = useState<ViewportSize>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  useEffect(() => {
    const updateSize = () => {
      setStageViewport(getStageViewport(stageRef.current));
    };
    updateSize();
    window.addEventListener('resize', updateSize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && stageRef.current) {
      ro = new ResizeObserver(updateSize);
      ro.observe(stageRef.current);
    }
    return () => {
      window.removeEventListener('resize', updateSize);
      ro?.disconnect();
    };
  }, []);

  // Keep Hi0 Browser window comfortably sized & centered until user manually drags/resizes,
  // and always clamp inside narrow viewports so it never clips off-screen or gets stuck tiny after 0x0 mount.
  useEffect(() => {
    if (browserMaximized) return;
    const vw = stageViewport.width;
    const vh = stageViewport.height;
    if (vw < 320 || vh < 260) return;
    if (!userPositionedBrowserRef.current) {
      const next = computeDefaultBrowserRect(vw, vh, clientId === 'mcp-console');
      setBrowserRect((prev) =>
        prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height
          ? prev
          : next,
      );
      return;
    }
    const pad = clientId === 'mcp-console' || vw < 960 ? 14 : 20;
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
  }, [stageViewport.width, stageViewport.height, browserMaximized, clientId]);

  // Continuous 120 FPS /ws/display across AGENT_CONTROL <-> HUMAN_TAKEOVER (zero PNG polling, zero reconnects)
  useEffect(() => {
    const wl = wlandRef.current;
    const el = containerRef.current;
    if (isAgentControl) {
      wasAgentControlRef.current = true;
      userPickedBrowserTabRef.current = false;
      if (hostBrowser.isHostBrowserModeRef.current && hostBrowser.activeSurfaceRef.current) {
        applyHostBrowserHandoffRef.current(hostBrowser.activeSurfaceRef.current, { changed: true });
      }
      requestAnimationFrame(() => publishCurrent());
      return;
    }

    agentGeomFetchedKeyRef.current = null;
    if (wasAgentControlRef.current) {
      wasAgentControlRef.current = false;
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
            rawLeft < 8 ||
            rawLeft + clampedW > vp.width - 8;
          const safeTop = Number.isFinite(rawTop)
            ? Math.max(minContentTop, Math.min(vp.height - 180, rawTop))
            : minContentTop + cascadeIdx * 24;
          const safeLeft = offscreen
            ? Math.max(12, Math.min(vp.width - clampedW - 12, 16 + cascadeIdx * 24))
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
  }, [isAgentControl]);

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

  useEffect(() => {
    if (isAgentControl || !hasEverBeenReady) return;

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

      const entries = wl.windows();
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
  }, [hasEverBeenReady, isAgentControl]);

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

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !hasEverBeenReady || displaySleeping) return;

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
                  pinnedKeysRef.current.has(targetVw.key),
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
      const list = withHostBrowserWindowEntry(
        syncAllWindows(
          wl,
          appsRef.current,
          controlStateRef.current,
          hiddenKeysRef.current,
          pinnedKeysRef.current,
          knownKeysRef.current,
          initializedKnownKeysRef,
          lastFocusedRef,
          pendingSnapsRef.current,
          el,
          () => publish(wl),
          toggleCapsuleStable,
          setDragSnapStable,
          buildZCoordinator(),
          handleWaylandStageSync,
        ),
      );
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
      clipboard: true,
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
            if (!cancelled && instance) syncBounds(instance);
          });
          resizeObserver.observe(el);
        }
        onWlandReadyRef.current?.(wl);
        publish(wl);
        // Auto-sync non-US browser keyboard layout via wland/keymaps (lazy chunk, zero impact on US/Safari)
        void import('wland/keymaps')
          .then(async ({ detectLayout, layoutKeymap }) => {
            if (cancelled) return;
            const detected = await detectLayout();
            if (!cancelled && detected && detected !== 'us' && typeof wl.engine.setKeymap === 'function') {
              wl.engine.setKeymap(layoutKeymap(detected));
            }
          })
          .catch(() => {});
      })
      .catch(() => {
        scheduleReconnect();
      });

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
      resizeObserver?.disconnect();
      initializedKnownKeysRef.current = false;
      knownKeysRef.current.clear();
      pendingSnapsRef.current.clear();
      setOpenCapsule(null);
      setDragSnapZone(null);
      wlandRef.current = null;
      onWlandReadyRef.current?.(null);
      onWindowsChangeRef.current?.(withHostBrowserWindowEntry([]), { webgl: 0, canvas2d: 0 });
      instance?.dispose();
    };
  }, [hasEverBeenReady, reconnectTick, clientId, displaySleeping]);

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
    browserActiveTabId,
    browserMinimized,
    browserMaximized,
    browserFocused,
    showBrowserInstallGuide,
  ]);

  const handleBrowserSelectTab = (tabId: string) => {
    userPickedBrowserTabRef.current = true;
    lastServerActiveTabIdRef.current = tabId;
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

  const openHostBrowserRef = useRef<() => Promise<boolean>>(async () => false);
  openHostBrowserRef.current = async () => {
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
    if (apiBrowserTabsRef.current.length > 0) {
      restoreHostBrowser();
      return true;
    }
    return handleBrowserNewTab();
  };

  useEffect(() => {
    const open = () => openHostBrowserRef.current();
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

  const handleBrowserZoomChange = (nextZoom: number) => {
    hostBrowser.setZoom(nextZoom);
    void hubFetch('/api/browser/tabs/zoom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zoom: nextZoom }),
    })
      .then((r) => r.json())
      .then((data: { ok?: boolean; zoom?: number }) => {
        if (data.ok && typeof data.zoom === 'number' && Number.isFinite(data.zoom)) {
          hostBrowser.setZoom(data.zoom);
        }
      })
      .catch(() => null);
  };

  const handleBrowserFindInPage = async (
    tabId: string,
    query: string,
    options?: { backwards?: boolean; clear?: boolean },
  ): Promise<BrowserFindResult> => {
    try {
      const res = await hubFetch('/api/browser/tabs/find', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: tabId,
          query,
          backwards: Boolean(options?.backwards),
          clear: Boolean(options?.clear),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        total?: number;
        current?: number;
      };
      return {
        ok: Boolean(res.ok && data.ok !== false),
        total: typeof data.total === 'number' ? data.total : 0,
        current: typeof data.current === 'number' ? data.current : 0,
      };
    } catch {
      return { ok: false, total: 0, current: 0 };
    }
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

  const handleBrowserClearData = async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await hubFetch('/api/browser/clear-data', { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) {
        return { ok: false, error: data.error };
      }
      closedBrowserUrlsRef.current = [];
      setBrowserContextMenu(null);
      setApiBrowserTabs([]);
      apiBrowserTabsRef.current = [];
      setBrowserActiveTabId(null);
      browserActiveTabIdRef.current = null;
      hostBrowser.setZoom(1);
      // Immediately re-open a fresh clean New Tab so the window stays open and ready
      void handleBrowserNewTab();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const runCapsuleLayout = (
    mode: 'left' | 'center' | 'right' | 'maximize' | 'fullscreen' | 'pin',
  ) => {
    const cap = openCapsule;
    const wl = wlandRef.current;
    const host = containerRef.current;
    if (!cap || !host) return;
    setOpenCapsule(null);
    if (cap.key === BROWSER_CAPSULE_KEY) {
      if (mode === 'left' || mode === 'center' || mode === 'right') {
        const vp = getStageViewport(host);
        const pad = MAXIMIZE_SIDE_INSET;
        const top = MAXIMIZE_TOP_OFFSET;
        const h = Math.max(360, vp.height - top - DOCK_CLEARANCE);
        const halfW = Math.floor((vp.width - pad * 3) / 2);
        userPositionedBrowserRef.current = true;
        setBrowserMaximized(false);
        setBrowserRect(
          mode === 'center'
            ? {
                x: Math.max(pad, Math.round((vp.width - Math.min(1100, vp.width - pad * 2)) / 2)),
                y: top,
                width: Math.min(1100, vp.width - pad * 2),
                height: h,
              }
            : {
                x: mode === 'left' ? pad : pad * 2 + halfW,
                y: top,
                width: halfW,
                height: h,
              },
        );
      } else if (mode === 'maximize') {
        setBrowserMaximized((v) => !v);
      } else if (mode === 'pin') {
        setBrowserPinned((v) => !v);
      }
      return;
    }
    if (!wl) return;
    if (mode === 'left' || mode === 'center' || mode === 'right') {
      snapWindowByKey(wl, cap.key, mode, getStageViewport(host), pendingSnapsRef.current);
    } else if (mode === 'maximize') {
      const win = wl.windows().find((w) => w.key === cap.key);
      if (win) {
        syncStageBounds(wl, host);
        win.setMaximized(!win.maximized);
      }
    } else if (mode === 'fullscreen') {
      const win = wl.windows().find((w) => w.key === cap.key);
      if (win) win.setFullscreen(!win.fullscreen);
    } else if (mode === 'pin') {
      if (pinnedKeysRef.current.has(cap.key)) {
        pinnedKeysRef.current.delete(cap.key);
      } else {
        pinnedKeysRef.current.add(cap.key);
      }
      publishCurrent();
    }
  };

  const isAgentWorking = Boolean(agentIdentity?.working);
  const hasNarration = isAgentWorking || agentRecentSteps.length > 0;
  const activeAgentLabel = agentIdentity?.label?.trim() || '';
  const activeAgentColor = agentIdentity?.color || '';

  const hostBrowserHighlight = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: hostBrowser.isHostBrowserMode,
    browserVisible: hasBrowserWindow && !browserMinimized,
    isAgentControl,
    actionHighlight,
    targetsNonBrowserWayland: Boolean(
      actionHighlight?.windowKey &&
        actionHighlight.windowKey !== BROWSER_CAPSULE_KEY &&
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
        const contained = computeContainedRect(vpW, vpH, logicalW, logicalH);
        return {
          kind: 'browser' as const,
          highlight: hostBrowserHighlight,
          box: { left: contained.left, top: contained.top, width: contained.width, height: contained.height },
          logicalWin: { x: 0, y: 0, width: logicalW, height: logicalH },
        };
      }
    }

    if (!isAgentControl || !actionHighlight) return null;
    const wl = wlandRef.current;
    if (!wl) return null;
    const allViewWins = wl.view.windows();
    const targetKey = actionHighlight.windowKey ?? null;

    const stageEl = stageRef.current;
    if (!stageEl) return null;
    const targetVw =
      (targetKey ? allViewWins.find((v) => v.key === targetKey) : undefined) ??
      allViewWins.find((v) => v.element.style.display !== 'none');
    if (!targetVw) return null;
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

  const hostBrowserViewportSlot = hostBrowser.isHostBrowserMode ? (
    <HostBrowserViewport
      interactive={!isAgentControl}
      clientId={clientId}
      remoteViewport={hostBrowser.viewport}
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

  return (
    <div className="hi0-live-stage" ref={stageRef}>
      <div
        className="hi0-wland-canvas-host"
        ref={containerRef}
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
            zIndex: 3800,
          }}
        >
          <AgentPointerOverlay highlight={actionHighlight} win={livePointerPlacement.logicalWin} />
        </div>
      ) : null}

      {/* Grounded Live Agent Status & Narration Pill over live 120 FPS Wayland stage */}
      {isAgentControl && hasNarration ? (
        <div className="hi0-agent-bottom">
          <div className="hi0-agent-narration" data-working={isAgentWorking}>
            <span
              className="hi0-agent-narration__dot"
              data-working={isAgentWorking}
              style={activeAgentColor ? { backgroundColor: activeAgentColor } : undefined}
              aria-hidden="true"
            />
            {isAgentWorking ? (
              <>
                <span className="hi0-agent-narration__who">
                  {activeAgentLabel || 'Agent'}
                </span>
                <span className="hi0-agent-narration__text">
                  {agentIdentity?.actionSummary || t('stage.agentStrip.executingFallback')}
                </span>
              </>
            ) : (
              <>
                <span className="hi0-agent-narration__who">
                  {agentRecentSteps[0].userLabel}
                </span>
                <span className="hi0-agent-narration__text">
                  {agentRecentSteps[0].summary}
                </span>
                {agentRecentSteps.length > 1 ? (
                  <span className="hi0-agent-narration__trail">
                    {agentRecentSteps[1].summary}
                  </span>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}

      {hasBrowserWindow && !browserMinimized && containerReady && containerRef.current
        ? createPortal(
            <Hi0BrowserWindow
              tabs={apiBrowserTabs}
              activeTabId={browserActiveTabId}
              rect={browserRect}
              maximized={browserMaximized}
              pinned={browserPinned}
              focused={browserFocused}
              agentControlActive={isAgentControl}
              zIndex={browserZIndex}
              zoom={hostBrowser.zoom}
              lastDownload={hostBrowser.lastDownload}
              canClearSession={!getMcpViewerToken()}
              contextMenu={browserContextMenu}
              onDismissContextMenu={() => {
                browserContextReqSeqRef.current += 1;
                setBrowserContextMenu(null);
              }}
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
              onOpenCapsule={(anchor) => toggleCapsuleStable(BROWSER_CAPSULE_KEY, anchor)}
              onSelectTab={handleBrowserSelectTab}
              onNewTab={(url) => {
                void handleBrowserNewTab(url);
              }}
              onCloseTab={handleBrowserCloseTab}
              onReopenClosedTab={handleBrowserReopenClosedTab}
              onNavigate={handleBrowserNavigate}
              onHistory={handleBrowserHistory}
              onZoomChange={handleBrowserZoomChange}
              onFindInPage={handleBrowserFindInPage}
              onClearBrowserData={handleBrowserClearData}
            />,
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

      {openCapsule
        ? createPortal(
            <div
              ref={capsuleRef}
              className="hi0-capsule-island arc-ui"
              role="dialog"
              aria-label={t('stage.capsule.aria')}
              style={{
                left: `${Math.max(58, Math.min(openCapsule.x, window.innerWidth - 58))}px`,
                top: `${Math.max(36, Math.min(openCapsule.y, window.innerHeight - 64))}px`,
              }}
            >
              <div className="hi0-capsule-island__row">
                <button
                  type="button"
                  className="hi0-capsule-btn"
                  aria-label={t('stage.capsule.snapLeft')}
                  title={t('stage.capsule.snapLeft')}
                  onClick={() => runCapsuleLayout('left')}
                >
                  <PanelLeft size={12.5} strokeWidth={1.6} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="hi0-capsule-btn"
                  aria-label={t('stage.capsule.snapRight')}
                  title={t('stage.capsule.snapRight')}
                  onClick={() => runCapsuleLayout('right')}
                >
                  <PanelRight size={12.5} strokeWidth={1.6} aria-hidden="true" />
                </button>
                <span className="hi0-capsule-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="hi0-capsule-btn"
                  data-active={openCapsule.pinned}
                  aria-label={openCapsule.pinned ? t('stage.capsule.unpin') : t('stage.capsule.pin')}
                  title={openCapsule.pinned ? t('stage.capsule.unpin') : t('stage.capsule.pin')}
                  onClick={() => runCapsuleLayout('pin')}
                >
                  <Pin size={12} strokeWidth={1.6} aria-hidden="true" />
                </button>
                {controlState === 'AWAITING_HUMAN' ? (
                  <>
                    <span className="hi0-capsule-sep" aria-hidden="true" />
                    <button
                      type="button"
                      className="hi0-capsule-btn"
                      aria-label={t('stage.capsule.takeover')}
                      title={t('stage.capsule.takeover')}
                      onClick={() => {
                        const cap = openCapsule;
                        setOpenCapsule(null);
                        onCapsuleActionRef.current?.({
                          key: cap.key,
                          appId: cap.appId,
                          title: cap.title,
                          mode: 'takeover',
                        });
                      }}
                    >
                      <Hand size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                  </>
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}

      {bootstrapIssue && (!hasEverBeenReady || !isAgentControl) ? (() => {
          const isMissingCli = bootstrapIssue.phase === 'need_container_cli';
          const isSpaceConflict = Boolean(
            bootstrapIssue.error?.includes('SPACE_DIR_NOT_EMPTY') ||
              bootstrapIssue.error?.includes('SPACE_DIR_FORBIDDEN'),
          );
          const message = isMissingCli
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
              })() : isMissingCli && bootstrapIssue.containerDownloadUrl && onOpenExternalUrl ? (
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
                  className="hi0-pill-retry"
                  disabled={retryingBootstrap}
                  onClick={onRetryBootstrap}
                >
                  {t('stage.status.retry')}
                </button>
              ) : null}
            </div>
          );
        })() : !hasEverBeenReady && !hideWaylandDisplayPill && !(hostBrowser.isHostBrowserMode && hasBrowserWindow && !browserMinimized) ? (
          <div className="hi0-stage-pill" role="status">
            <span className="hi0-pill-dot" />
            <span>{t('stage.status.waking')}</span>
          </div>
      ) : linkStatus === 'error' && !hideWaylandDisplayPill ? (
        <div className="hi0-stage-pill hi0-stage-pill--action" role="status">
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
      ) : linkStatus === 'reconnecting' && !hideWaylandDisplayPill ? (
        <div className="hi0-stage-pill" role="status">
          <span className="hi0-pill-dot" />
          <span>{t('stage.status.reconnecting')}</span>
        </div>
      ) : null}
    </div>
  );
}
