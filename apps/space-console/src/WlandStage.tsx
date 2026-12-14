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
  type BrowserRect,
  type BrowserTabItem,
} from './components/Hi0BrowserWindow';
import {
  computeContainedRect,
  createHostBrowserWindowEntry,
  HOST_BROWSER_HIDDEN_SLEEP_MS,
  HostBrowserViewport,
  parseHostedWaylandBrowserTabId,
  reconcileHostBrowserTabs,
  resolveHostBrowserPointerHighlight,
  resolveHostBrowserSurfaceHandoff,
  shouldHideWaylandStatusPill,
  shouldSleepHostBrowserStream,
  useHostBrowserController,
  type BrowserBackendKind,
  type HostBrowserActiveSurface,
} from './components/HostBrowserViewport';
import { t, useI18n } from './i18n';

export type RuntimeAppId = string;

export interface RendererStats {
  webgl: number;
  canvas2d: number;
}

export interface CapsuleActionPayload {
  key: string;
  appId: string;
  title: string;
  mode: 'ask' | 'summarize' | 'takeover';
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
  agentBusy?: boolean;
  agentIdentity?: AgentStageIdentity | null;
  agentRecentSteps?: readonly AgentStageStepSummary[];
  actionHighlight?: LiveActivityHighlight | null;
  nativeFocused?: boolean;
  allocateWindowZ?: () => number;
  getTopWindowZ?: () => number;
  onWaylandWindowFocus?: () => void;
  onCapsuleAction?: (payload: CapsuleActionPayload) => void;
  onRequestTakeover?: () => void;
  onOpenActivity?: () => void;
  onRedirectNativeApp?: (nativeId: 'files') => void;
  onAgentStageCountChange?: (count: number) => void;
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

interface BrowserSyncBridge {
  isHostBrowserMode: boolean;
  viewportEl: HTMLDivElement | null;
  activeTabId: string | null;
  minimized: boolean;
  maximized: boolean;
  viewportSize: { width: number; height: number } | null;
  closingTabIds: Set<string>;
  closingAll: boolean;
  tabVisibleMap: Map<string, boolean>;
  onClearClosingState: () => void;
  onSyncBrowser: (
    liveTabs: Array<{ id: string; appId: string; title: string; key: string }>,
    topZ: number,
    anyBrowserFocused: boolean,
  ) => void;
  onWaylandStageSync?: (info: {
    visibleWaylandCount: number;
    waylandWindowZIndices: number[];
    waylandActivatedInAgentControl: boolean;
  }) => void;
  onRestoreBrowser: () => void;
  onMinimizeBrowser: () => void;
  onCloseBrowser: () => void;
}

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
    void fetch('/api/stage/viewport', {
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

function isLegacyLinuxFilesAppId(appId: string): boolean {
  const lower = (appId || '').trim().toLowerCase();
  return lower === 'nautilus' || lower === 'org.gnome.nautilus';
}

function syncAllWindows(
  wl: Wland,
  apps: readonly GuestAppInfo[],
  controlState: ControlState,
  agentBusy: boolean,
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
  browserBridge?: BrowserSyncBridge,
  redirectedFilesKeys?: Set<string>,
  onRedirectNativeApp?: (nativeId: 'files') => void,
): WindowEntry[] {
  const rawEntries = wl.windows();
  const rawViewByKey = new Map(wl.view.windows().map((vw) => [vw.key, vw]));
  const entries: WindowEntry[] = [];
  const rawActiveKeys = new Set(rawEntries.map((e) => e.key));
  if (redirectedFilesKeys) {
    for (const key of redirectedFilesKeys) {
      if (!rawActiveKeys.has(key)) redirectedFilesKeys.delete(key);
    }
  }
  for (const e of rawEntries) {
    if (isLegacyLinuxFilesAppId(e.appId)) {
      const vw = rawViewByKey.get(e.key);
      if (vw) {
        vw.element.style.display = 'none';
      }
      if (redirectedFilesKeys && !redirectedFilesKeys.has(e.key)) {
        redirectedFilesKeys.add(e.key);
        try {
          e.close();
        } catch {
          // Ignore already-closing windows
        }
        onRedirectNativeApp?.('files');
      }
      continue;
    }
    entries.push(e);
  }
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
  const isHostBrowserMode = Boolean(browserBridge?.isHostBrowserMode);
  const newlyMappedStandaloneKeys = new Set<string>();
  if (wasInitialized) {
    for (const e of entries) {
      if (
        !parseHostedWaylandBrowserTabId(e.appId, isHostBrowserMode) &&
        !e.minimized &&
        !hiddenKeys.has(e.key) &&
        !knownKeys.has(e.key)
      ) {
        newlyMappedStandaloneKeys.add(e.key);
      }
    }
  }

  if (initializedKnownKeys.current && controlState !== 'AGENT_CONTROL') {
    const visibleEntries = entries.filter(
      (e) =>
        !parseHostedWaylandBrowserTabId(e.appId, isHostBrowserMode) &&
        !e.minimized &&
        !hiddenKeys.has(e.key),
    );
    const newlyAppeared = visibleEntries.filter((e) => !knownKeys.has(e.key));
    const existingVisible = visibleEntries.filter((e) => knownKeys.has(e.key));
    if (newlyAppeared.length > 0) {
      const vp = getStageViewport(hostEl);
      const minContentTop = MAXIMIZE_TOP_OFFSET + TITLEBAR_HEIGHT;
      const maxWorkW = Math.max(320, vp.width - MAXIMIZE_SIDE_INSET * 2);
      const maxWorkH = Math.max(200, vp.height - minContentTop - DOCK_CLEARANCE);
      // Comfortable default ceiling so newly opened apps (e.g. Chromium) never crowd the Island or Dock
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

  const liveBrowserTabs: Array<{ id: string; appId: string; title: string; key: string; vw: ViewWindow }> = [];
  let anyBrowserFocused = false;
  const isAgentReadOnly = controlState === 'AGENT_CONTROL';
  const stageVp = hostEl ? getStageViewport(hostEl) : null;
  const standaloneWindows: Array<{ vw: ViewWindow; isHidden: boolean; isFocused: boolean; effectiveZ: number }> = [];

  // Ensure BROWSER_CAPSULE_KEY claims its initial base z-index BEFORE standalone windows
  // (container-wayland browser hosting mode only; Host GPU Browser manages its own lifecycle).
  if (
    browserBridge &&
    !isHostBrowserMode &&
    wl.view.windows().some((vw) => {
      const tid = parseHostedWaylandBrowserTabId(vw.appId, isHostBrowserMode);
      return tid !== null && !browserBridge.closingTabIds.has(tid);
    })
  ) {
    zCoord.getOrAssignKey(BROWSER_CAPSULE_KEY, false);
  }

  for (const vw of wl.view.windows()) {
    if (isLegacyLinuxFilesAppId(vw.appId)) {
      vw.element.style.display = 'none';
      continue;
    }
    const raw = entries.find((e) => e.key === vw.key);
    const browserTabId = parseHostedWaylandBrowserTabId(vw.appId, isHostBrowserMode);
    if (browserTabId) {
      liveBrowserTabs.push({
        id: browserTabId,
        appId: vw.appId,
        title: raw?.title || vw.title || 'Chromium',
        key: vw.key,
        vw,
      });
      if (!zCoord.nativeFocused && (raw?.focused || (!anyFocused && vw.key === lastFocusedRef.current))) {
        anyBrowserFocused = true;
      }
      // Strip standard Hi0 titlebar/resize chrome from hosted browser tabs
      vw.element.classList.add('hi0-window', 'hi0-window--browser-tab');
      vw.element.dataset.browserTabId = browserTabId;
      vw.element.dataset.decorated = 'false';
      vw.element.querySelector(':scope > .hi0-win-bar')?.remove();
      vw.element.querySelectorAll(':scope > .hi0-win-resize').forEach((n) => n.remove());
      continue;
    }

    // Self-heal any container Chromium surface that was previously tagged/mounted before host-cdp mode settled
    if (vw.element.classList.contains('hi0-window--browser-tab')) {
      vw.element.classList.remove('hi0-window--browser-tab');
      delete vw.element.dataset.browserTabId;
    }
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
    const isAgentExecuting = Boolean(agentBusy && isFocused);
    vw.element.dataset.agentActive = String(isAgentExecuting);
    vw.element.dataset.agentBusy = String(isAgentExecuting);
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

  if (browserBridge?.onWaylandStageSync) {
    const visibleStandalone = standaloneWindows.filter((item) => !item.isHidden);
    const waylandActivatedInAgentControl =
      isAgentReadOnly &&
      visibleStandalone.some(
        (item) => item.isFocused || newlyMappedStandaloneKeys.has(item.vw.key),
      );
    browserBridge.onWaylandStageSync({
      visibleWaylandCount: visibleStandalone.length,
      waylandWindowZIndices: visibleStandalone.map((item) => item.effectiveZ),
      waylandActivatedInAgentControl,
    });
  }

  // Mount active container Wayland Chromium tab inside Hi0BrowserWindow's viewport
  // ONLY when NOT in Host GPU Browser mode.
  let visibleBrowserTabs = liveBrowserTabs;
  if (browserBridge && !isHostBrowserMode) {
    const liveTabIdSet = new Set(liveBrowserTabs.map((t) => t.id));
    // Clean up closingTabIds that have actually disappeared from Wayland
    for (const closingId of Array.from(browserBridge.closingTabIds)) {
      if (!liveTabIdSet.has(closingId)) {
        browserBridge.closingTabIds.delete(closingId);
      }
    }
    // If all closing tabs are gone, or a brand-new unseen tab arrived, lift the closingAll suppression
    const hasBrandNewTab = liveBrowserTabs.some((t) => !browserBridge.closingTabIds.has(t.id));
    if (browserBridge.closingAll && (liveBrowserTabs.length === 0 || hasBrandNewTab)) {
      browserBridge.onClearClosingState();
    }
    visibleBrowserTabs = liveBrowserTabs.filter((t) => !browserBridge.closingTabIds.has(t.id));

    // Clean stale keys from tabVisibleMap
    const liveBrowserKeys = new Set(liveBrowserTabs.map((t) => t.key));
    for (const k of Array.from(browserBridge.tabVisibleMap.keys())) {
      if (!liveBrowserKeys.has(k)) {
        browserBridge.tabVisibleMap.delete(k);
      }
    }

    if (visibleBrowserTabs.length === 0) {
      zCoord.windowZMap.delete(BROWSER_CAPSULE_KEY);
    }
    const browserZ =
      visibleBrowserTabs.length > 0
        ? zCoord.getOrAssignKey(BROWSER_CAPSULE_KEY, wasInitialized && !browserBridge.minimized)
        : 0;
    const effectiveTabId =
      (browserBridge.activeTabId && visibleBrowserTabs.some((t) => t.id === browserBridge.activeTabId)
        ? browserBridge.activeTabId
        : visibleBrowserTabs[0]?.id) ?? null;

    for (const item of liveBrowserTabs) {
      const isClosing = browserBridge.closingTabIds.has(item.id);
      const isActive = !isClosing && !browserBridge.minimized && item.id === effectiveTabId;
      if (!isAgentReadOnly) {
        const prevVis = browserBridge.tabVisibleMap.get(item.key);
        if (prevVis !== isActive) {
          browserBridge.tabVisibleMap.set(item.key, isActive);
          try {
            wl.engine.setVisible(item.vw.conn, item.vw.surface, isActive);
          } catch {
            // Ignore closing surface
          }
        }
      }
      if (isActive && browserBridge.viewportEl) {
        if (item.vw.element.parentElement !== browserBridge.viewportEl) {
          browserBridge.viewportEl.appendChild(item.vw.element);
        }
        item.vw.element.style.display = '';
        item.vw.element.style.left = '0px';
        item.vw.element.style.top = '0px';
        item.vw.element.dataset.minimized = 'false';
        const vpW = browserBridge.viewportEl.clientWidth;
        const vpH = browserBridge.viewportEl.clientHeight;
        const surfW = item.vw.element.offsetWidth;
        const surfH = item.vw.element.offsetHeight;
        if (vpW > 0 && vpH > 0 && surfW > 0 && surfH > 0) {
          if (surfW > vpW + 2 || surfH > vpH + 2) {
            const s = Math.min(1, vpW / surfW, vpH / surfH);
            const ox = Math.max(0, Math.round((vpW - surfW * s) / 2));
            const oy = Math.max(0, Math.round((vpH - surfH * s) / 2));
            item.vw.element.style.transformOrigin = 'top left';
            item.vw.element.style.transform = `translate3d(${ox}px, ${oy}px, 0) scale(${s})`;
          } else if (isAgentReadOnly && (surfW < vpW - 2 || surfH < vpH - 2)) {
            const ox = Math.max(0, Math.round((vpW - surfW) / 2));
            const oy = Math.max(0, Math.round((vpH - surfH) / 2));
            item.vw.element.style.transformOrigin = 'top left';
            item.vw.element.style.transform = `translate3d(${ox}px, ${oy}px, 0)`;
          } else {
            item.vw.element.style.transform = '';
            item.vw.element.style.transformOrigin = '';
          }
        }
      } else {
        if (isClosing && hostEl && item.vw.element.parentElement !== hostEl) {
          hostEl.appendChild(item.vw.element);
        }
        item.vw.element.style.display = 'none';
        item.vw.element.style.transform = '';
        item.vw.element.style.transformOrigin = '';
        item.vw.element.dataset.minimized = 'true';
      }
    }
    browserBridge.onSyncBrowser(
      visibleBrowserTabs.map(({ id, appId, title, key }) => ({ id, appId, title, key })),
      browserZ,
      anyBrowserFocused && visibleBrowserTabs.length > 0,
    );
  }

  const nonBrowserEntries = entries
    .filter((entry) => !parseHostedWaylandBrowserTabId(entry.appId, isHostBrowserMode))
    .map((entry) => {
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

  if (visibleBrowserTabs.length > 0 && browserBridge && !isHostBrowserMode) {
    const activeTabInfo =
      visibleBrowserTabs.find((t) => t.id === browserBridge.activeTabId) ?? visibleBrowserTabs[0];
    const baseEntry = entries.find((e) => e.key === activeTabInfo.key);
    if (baseEntry) {
      nonBrowserEntries.push({
        ...baseEntry,
        appId: 'chromium',
        title: activeTabInfo.title || 'Chromium',
        minimized: browserBridge.minimized,
        maximized: browserBridge.maximized,
        focused: !browserBridge.minimized && anyBrowserFocused,
        raise() {
          browserBridge.onRestoreBrowser();
        },
        restore() {
          browserBridge.onRestoreBrowser();
        },
        minimize() {
          browserBridge.onMinimizeBrowser();
        },
        close() {
          browserBridge.onCloseBrowser();
        },
      });
    }
  }

  return nonBrowserEntries;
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
  agentBusy = false,
  agentIdentity = null,
  agentRecentSteps = [],
  actionHighlight = null,
  nativeFocused = false,
  allocateWindowZ,
  getTopWindowZ,
  onWaylandWindowFocus,
  onCapsuleAction,
  onRequestTakeover,
  onOpenActivity,
  onRedirectNativeApp,
  onAgentStageCountChange,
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
  const redirectedFilesKeysRef = useRef<Set<string>>(new Set());
  const onRedirectNativeAppRef = useRef(onRedirectNativeApp);
  onRedirectNativeAppRef.current = onRedirectNativeApp;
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
  const agentBusyRef = useRef(agentBusy);
  const nativeFocusedRef = useRef(nativeFocused);
  const allocateWindowZRef = useRef(allocateWindowZ);
  const getTopWindowZRef = useRef(getTopWindowZ);
  const onWaylandWindowFocusRef = useRef(onWaylandWindowFocus);
  const windowReportTimerRef = useRef<number | null>(null);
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
  agentBusyRef.current = agentBusy;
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
        const res = await fetch('/api/system/bootstrap/apple-container');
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

  // Hi0 Native Browser Window state (hosts chromeless Chromium tabs with Arc/Dia vertical sidebar)
  const browserViewportRef = useRef<HTMLDivElement | null>(null);
  const browserViewportSizeRef = useRef<{ width: number; height: number } | null>(null);
  const [liveBrowserTabs, setLiveBrowserTabs] = useState<
    Array<{ id: string; appId: string; title: string; key: string }>
  >([]);
  const [apiBrowserTabs, setApiBrowserTabs] = useState<BrowserTabItem[]>([]);
  const [browserActiveTabId, setBrowserActiveTabId] = useState<string | null>(null);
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
  const [browserYielded, setBrowserYielded] = useState(false);
  const [browserZIndex, setBrowserZIndex] = useState(100);
  const userPositionedBrowserRef = useRef(false);
  const computeDefaultBrowserRect = (vw: number, vh: number, isMcpPane: boolean): BrowserRect => {
    const safeW = vw >= 200 ? vw : 1280;
    const safeH = vh >= 200 ? vh : 800;
    const pad = isMcpPane || safeW < 960 ? 14 : 24;
    const top = 66;
    const bottomReserve = isMcpPane ? 86 : 96;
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
  const browserYieldedRef = useRef(browserYielded);
  const browserZIndexRef = useRef(browserZIndex);
  const browserRectRef = useRef(browserRect);
  const apiBrowserTabsRef = useRef(apiBrowserTabs);
  const liveBrowserTabsRef = useRef(liveBrowserTabs);
  const browserClosingIdsRef = useRef<Set<string>>(new Set());
  const browserClosingAllRef = useRef(false);
  const browserClosingAllTimerRef = useRef<number | null>(null);
  const browserTabVisibleRef = useRef<Map<string, boolean>>(new Map());
  const fitActiveBrowserTabRef = useRef<(force?: boolean, tabIdOverride?: string | null) => void>(
    () => {},
  );
  browserActiveTabIdRef.current = browserActiveTabId;
  browserMinimizedRef.current = browserMinimized;
  browserMaximizedRef.current = browserMaximized;
  browserPinnedRef.current = browserPinned;
  browserFocusedRef.current = browserFocused;
  browserYieldedRef.current = browserYielded;
  browserZIndexRef.current = browserZIndex;
  browserRectRef.current = browserRect;
  apiBrowserTabsRef.current = apiBrowserTabs;
  liveBrowserTabsRef.current = liveBrowserTabs;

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
      windowZMapRef.current.delete(BROWSER_CAPSULE_KEY);
      if (browserYieldedRef.current) {
        setBrowserYielded(false);
        browserYieldedRef.current = false;
      }
    } else if (becameNonEmpty) {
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
        if (browserYieldedRef.current) {
          setBrowserYielded(false);
          browserYieldedRef.current = false;
        }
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
    isAgentControl: controlState === 'AGENT_CONTROL',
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
    watchKey: `${controlState}:${actionHighlight?.actionId ?? ''}:${apps.length}:${apps.some((a) => a.id === 'chromium' && a.running) ? 1 : 0}`,
  });

  applyHostBrowserHandoffRef.current = (surface, opts) => {
    if (!hostBrowser.isHostBrowserModeRef.current || apiBrowserTabsRef.current.length === 0) {
      return;
    }
    const isAgent = isAgentControlRef.current;
    // Outside AGENT_CONTROL, only apply explicit activeSurface transitions (or un-yield when all Wayland apps close)
    // so we never fight manual human clicks on Chromium in the Dock.
    if (!isAgent && !opts?.changed && !opts?.waylandActivatedInAgentControl && !browserYieldedRef.current) {
      return;
    }

    let visibleWaylandCount = opts?.visibleWaylandCount;
    let waylandWindowZIndices = opts?.waylandWindowZIndices;
    if (visibleWaylandCount === undefined || waylandWindowZIndices === undefined) {
      const wl = wlandRef.current;
      const visibleStandalone = (wl?.windows() ?? []).filter(
        (w) =>
          !isLegacyLinuxFilesAppId(w.appId) &&
          !parseHostedWaylandBrowserTabId(w.appId, true) &&
          !w.minimized &&
          !hiddenKeysRef.current.has(w.key),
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
      currentBrowserYielded: browserYieldedRef.current,
      waylandWindowActivatedInAgentControl: opts?.waylandActivatedInAgentControl,
    });

    if (decision.action === 'none') return;

    let changedAny = false;
    if (decision.action === 'yield' || decision.action === 'lower') {
      if (browserYieldedRef.current !== decision.nextYielded) {
        browserYieldedRef.current = decision.nextYielded;
        setBrowserYielded(decision.nextYielded);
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
        windowZMapRef.current.set(BROWSER_CAPSULE_KEY, decision.loweredZIndex);
        browserZIndexRef.current = decision.loweredZIndex;
        setBrowserZIndex(decision.loweredZIndex);
        changedAny = true;
      }
    } else if (decision.action === 'raise') {
      if (browserYieldedRef.current !== false) {
        browserYieldedRef.current = false;
        setBrowserYielded(false);
        changedAny = true;
      }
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
      const res = await fetch('/api/browser/tabs', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        backend?: BrowserBackendKind;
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
        const serverSwitched =
          reconciled.nextLastServerActiveTabId !== lastServerActiveTabIdRef.current &&
          reconciled.activeTabId === reconciled.nextLastServerActiveTabId;
        lastServerActiveTabIdRef.current = reconciled.nextLastServerActiveTabId;
        if (hostBrowser.isHostBrowserModeRef.current) {
          applyHostBrowserTabs(reconciled.tabs, reconciled.activeTabId, !hadTabs && reconciled.tabs.length > 0);
        } else {
          setApiBrowserTabs(reconciled.tabs);
          apiBrowserTabsRef.current = reconciled.tabs;
          if (reconciled.activeTabId !== browserActiveTabIdRef.current) {
            setBrowserActiveTabId(reconciled.activeTabId);
            browserActiveTabIdRef.current = reconciled.activeTabId;
          }
          if (serverSwitched) {
            requestAnimationFrame(() => publishCurrent());
          }
        }
      }
    } catch {
      // Ignore transient poll errors
    }
  };

  const focusActiveBrowserSurface = (tabId?: string | null) => {
    const wl = wlandRef.current;
    if (browserYieldedRef.current) {
      browserYieldedRef.current = false;
      setBrowserYielded(false);
    }
    const nextZ = raiseWindowKey(BROWSER_CAPSULE_KEY, null, browserPinnedRef.current, true);
    setBrowserZIndex(nextZ);
    browserZIndexRef.current = nextZ;
    setBrowserFocused(true);
    browserFocusedRef.current = true;
    if (hostBrowser.isHostBrowserModeRef.current) {
      wl?.input.blur();
      return;
    }
    if (!wl) return;
    const targetTabId = tabId ?? browserActiveTabIdRef.current;
    const tabWin =
      wl
        .windows()
        .find((w) => parseHostedWaylandBrowserTabId(w.appId, false) === targetTabId) ??
      wl.windows().find((w) => parseHostedWaylandBrowserTabId(w.appId, false) !== null);
    if (tabWin) {
      tabWin.setVisible(true);
      if (tabWin.minimized) tabWin.restore();
      tabWin.raise();
    }
  };

  const buildBrowserBridge = (): BrowserSyncBridge => ({
    isHostBrowserMode: hostBrowser.isHostBrowserModeRef.current,
    viewportEl: browserViewportRef.current,
    activeTabId: browserActiveTabIdRef.current,
    minimized: browserMinimizedRef.current,
    maximized: browserMaximizedRef.current,
    viewportSize: browserViewportSizeRef.current,
    closingTabIds: browserClosingIdsRef.current,
    closingAll: browserClosingAllRef.current,
    tabVisibleMap: browserTabVisibleRef.current,
    onClearClosingState: clearBrowserClosingState,
    onWaylandStageSync: (info) => {
      if (!hostBrowser.isHostBrowserModeRef.current) return;
      applyHostBrowserHandoffRef.current(hostBrowser.activeSurfaceRef.current, {
        visibleWaylandCount: info.visibleWaylandCount,
        waylandWindowZIndices: info.waylandWindowZIndices,
        waylandActivatedInAgentControl: info.waylandActivatedInAgentControl,
        fromSyncAllWindows: true,
      });
    },
    onSyncBrowser: (tabs, topZ, anyFocused) => {
      setLiveBrowserTabs((prev) => {
        if (
          prev.length === tabs.length &&
          prev.every((p, i) => p.id === tabs[i].id && p.title === tabs[i].title && p.key === tabs[i].key)
        ) {
          return prev;
        }
        return tabs;
      });
      if (tabs.length > 0) {
        setBrowserZIndex((prev) => (topZ > 0 && topZ !== prev ? topZ : prev));
        setBrowserFocused(anyFocused);
        setBrowserActiveTabId((prev) => {
          if (prev && tabs.some((t) => t.id === prev)) return prev;
          return tabs[0].id;
        });
      }
    },
    onRestoreBrowser: () => {
      setBrowserMinimized(false);
      browserMinimizedRef.current = false;
      setBrowserYielded(false);
      browserYieldedRef.current = false;
      try {
        sessionStorage.removeItem('hi0.browser.minimized');
      } catch {
        // Ignore
      }
      focusActiveBrowserSurface();
      requestAnimationFrame(() => publishCurrent());
    },
    onMinimizeBrowser: () => {
      setBrowserMinimized(true);
      browserMinimizedRef.current = true;
      setBrowserYielded(false);
      browserYieldedRef.current = false;
      const wl = wlandRef.current;
      if (wl && !hostBrowser.isHostBrowserModeRef.current) {
        for (const w of wl.windows()) {
          if (parseHostedWaylandBrowserTabId(w.appId, false)) {
            w.setVisible(false);
            browserTabVisibleRef.current.set(w.key, false);
          }
        }
      }
      try {
        sessionStorage.setItem('hi0.browser.minimized', '1');
      } catch {
        // Ignore
      }
      setBrowserFocused(false);
      browserFocusedRef.current = false;
      requestAnimationFrame(() => publishCurrent());
    },
    onCloseBrowser: () => {
      const wl = wlandRef.current;
      const host = containerRef.current;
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

      for (const t of apiBrowserTabsRef.current) {
        browserClosingIdsRef.current.add(t.id);
      }
      for (const t of liveBrowserTabsRef.current) {
        browserClosingIdsRef.current.add(t.id);
      }
      if (wl && !hostBrowser.isHostBrowserModeRef.current) {
        const vwByKey = new Map(wl.view.windows().map((vw) => [vw.key, vw]));
        for (const w of wl.windows()) {
          const tid = parseHostedWaylandBrowserTabId(w.appId, false);
          const isAnyChromium = Boolean(tid) || /^chrom/i.test((w.appId ?? '').trim());
          if (!isAnyChromium) continue;
          if (tid) browserClosingIdsRef.current.add(tid);
          const vw = vwByKey.get(w.key);
          if (vw) {
            vw.element.style.display = 'none';
            if (host && vw.element.parentElement !== host) {
              host.appendChild(vw.element);
            }
          }
          browserTabVisibleRef.current.set(w.key, false);
          try {
            w.setVisible(false);
            w.close();
          } catch {
            // Ignore already closing window
          }
        }
      }
      try {
        sessionStorage.removeItem('hi0.browser.minimized');
      } catch {
        // Ignore
      }
      setApiBrowserTabs([]);
      apiBrowserTabsRef.current = [];
      setLiveBrowserTabs([]);
      setBrowserActiveTabId(null);
      setBrowserMinimized(false);
      setBrowserYielded(false);
      setBrowserFocused(false);
      browserFocusedRef.current = false;
      browserMinimizedRef.current = false;
      browserYieldedRef.current = false;
      browserActiveTabIdRef.current = null;
      windowZMapRef.current.delete(BROWSER_CAPSULE_KEY);
      requestAnimationFrame(() => publishCurrent());

      void fetch('/api/browser/close-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .catch(() => null)
        .finally(() => {
          if (hostBrowser.isHostBrowserModeRef.current) {
            window.setTimeout(() => {
              clearBrowserClosingState();
              browserClosingIdsRef.current.clear();
              publishCurrent();
            }, 220);
          } else {
            requestAnimationFrame(() => publishCurrent());
          }
        });
    },
  });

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
      void fetch('/api/windows/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ windows: payload }),
      }).catch(() => null);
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
    if (!hostBrowser.isHostBrowserModeRef.current || apiBrowserTabsRef.current.length === 0) {
      return entries;
    }
    if (entries.some((e) => e.key === BROWSER_CAPSULE_KEY)) {
      return entries;
    }
    const activeTab =
      apiBrowserTabsRef.current.find((tab) => tab.id === browserActiveTabIdRef.current) ??
      apiBrowserTabsRef.current[0];
    const hidden = browserMinimizedRef.current || browserYieldedRef.current;
    return [
      ...entries,
      createHostBrowserWindowEntry({
        key: BROWSER_CAPSULE_KEY,
        title: activeTab?.title || 'Chromium',
        focused: !hidden && browserFocusedRef.current && !nativeFocusedRef.current,
        maximized: browserMaximizedRef.current,
        minimized: hidden,
        onRestore: () => buildBrowserBridge().onRestoreBrowser(),
        onMinimize: () => buildBrowserBridge().onMinimizeBrowser(),
        onClose: () => buildBrowserBridge().onCloseBrowser(),
        onSetMaximized: (maximized) => setBrowserMaximized(maximized),
      }),
    ];
  };

  const publishCurrent = () => {
    const wl = wlandRef.current;
    if (!wl) {
      if (hostBrowser.isHostBrowserModeRef.current) {
        const list = withHostBrowserWindowEntry([]);
        setLiveSurfaceCount(list.length);
        onWindowsChangeRef.current?.(list, { webgl: 0, canvas2d: 0 });
        reportWindowsToHub(list);
      }
      return;
    }
    const list = withHostBrowserWindowEntry(
      syncAllWindows(
        wl,
        appsRef.current,
        controlStateRef.current,
        agentBusyRef.current,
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
        buildBrowserBridge(),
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
      if (target?.closest('.hi0-win-pill')) return;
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
  }, [apps, controlState, agentBusy, locale]);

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
      const nextY = Math.max(66, Math.min(vh - nextH - 84, prev.y));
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
        const hostMode = hostBrowser.isHostBrowserModeRef.current;
        let cascadeIdx = 0;
        for (const vw of wl.view.windows()) {
          vw.element.style.transform = '';
          vw.element.style.transformOrigin = '';
          if (parseHostedWaylandBrowserTabId(vw.appId, hostMode) || vw.maximized || vw.fullscreen) {
            continue;
          }
          const rawLeft = parseFloat(vw.element.style.left);
          const rawTop = parseFloat(vw.element.style.top);
          const winW = vw.element.offsetWidth || 720;
          const winH = vw.element.offsetHeight || 520;
          const maxW = Math.max(320, vp.width - 24);
          const maxH = Math.max(260, vp.height - 156);
          const needsResize = winW > maxW || winH > maxH;
          const clampedW = Math.min(winW, maxW);
          const clampedH = Math.min(winH, maxH);
          const offscreen =
            !Number.isFinite(rawLeft) ||
            rawLeft < 8 ||
            rawLeft + clampedW > vp.width - 8;
          const safeTop = Number.isFinite(rawTop)
            ? Math.max(58, Math.min(vp.height - 180, rawTop))
            : 58 + cascadeIdx * 24;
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
        requestAnimationFrame(() => fitActiveBrowserTabRef.current(true));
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

  useEffect(() => {
    onAgentStageCountChange?.(isAgentControl ? liveSurfaceCount : 0);
  }, [isAgentControl, liveSurfaceCount, onAgentStageCountChange]);

  // On-demand single lightweight JSON geometry lookup (zero polling, zero PNGs) for exact Agent pointer coordinates
  useEffect(() => {
    if (!isAgentControl || !actionHighlight) return;
    const targetKey = actionHighlight.windowKey || '__active__';
    if (agentGeomFetchedKeyRef.current === targetKey) return;
    agentGeomFetchedKeyRef.current = targetKey;
    let cancelled = false;
    void fetch('/api/agent/stage', { cache: 'no-store' })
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
      isDecoratedNonBrowser: boolean,
    ): WindowRect => {
      if (item.layout === 'left' || item.layout === 'right' || item.layout === 'center') {
        const snapped = computeSnapRect(item.layout, vp);
        return isDecoratedNonBrowser
          ? { ...snapped, height: Math.max(200, snapped.height - TITLEBAR_HEIGHT) }
          : snapped;
      }
      const srcW = Math.max(320, item.viewportWidth || 1280);
      const srcH = Math.max(240, item.viewportHeight || 800);
      const scaleX = vp.width / srcW;
      const scaleY = vp.height / srcH;
      const minW = isDecoratedNonBrowser ? 320 : 380;
      const maxW = Math.max(minW, vp.width - MAXIMIZE_SIDE_INSET * 2);
      const maxH = Math.max(
        220,
        vp.height - MAXIMIZE_TOP_OFFSET - DOCK_CLEARANCE - (isDecoratedNonBrowser ? TITLEBAR_HEIGHT : 0),
      );
      const width = Math.max(minW, Math.min(maxW, Math.round(item.width * scaleX)));
      const height = Math.max(220, Math.min(maxH, Math.round(item.height * scaleY)));
      const x = Math.max(
        MAXIMIZE_SIDE_INSET,
        Math.min(vp.width - width - MAXIMIZE_SIDE_INSET, Math.round(item.x * scaleX)),
      );
      const y = Math.max(
        MAXIMIZE_TOP_OFFSET,
        Math.min(vp.height - height - DOCK_CLEARANCE, Math.round(item.y * scaleY)),
      );
      return { x, y, width, height };
    };

    const applyPendingAgentLayouts = (wl: Wland) => {
      if (pendingAgentLayouts.size === 0) return;
      const vp = getStageViewport(el);
      const viewWins = wl.view.windows();
      const hostMode = hostBrowser.isHostBrowserModeRef.current;
      for (const [layoutKey, item] of Array.from(pendingAgentLayouts.entries())) {
        const targetNorm = (item.appId || '').trim().toLowerCase();
        const vw =
          viewWins.find((v) => !parseHostedWaylandBrowserTabId(v.appId, hostMode) && v.key === item.key) ??
          (targetNorm
            ? viewWins.find(
                (v) =>
                  !parseHostedWaylandBrowserTabId(v.appId, hostMode) &&
                  (v.appId || '').trim().toLowerCase() === targetNorm,
              )
            : undefined);
        if (!vw) continue;
        pendingAgentLayouts.delete(layoutKey);
        const raw = wl.windows().find((w) => w.key === vw.key);
        if (item.layout === 'maximize') {
          if (raw && !raw.maximized) raw.setMaximized(true);
        } else {
          if (raw?.maximized) raw.setMaximized(false);
          if (raw?.fullscreen) raw.setFullscreen(false);
          applyWindowRect(wl, vw, resolveHydratedRect(item, vp, true));
        }
      }
    };

    const hydrateManualLayouts = (wl: Wland) => {
      void fetch('/api/windows/layout', { cache: 'no-store' })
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
            const hostMode = hostBrowser.isHostBrowserModeRef.current;
            if (layoutWins.length > 0) {
              const vp = getStageViewport(el);
              let latestBrowserItem: HubManualWindowLayout | null = null;
              pendingAgentLayouts.clear();
              for (const item of layoutWins) {
                if (parseHostedWaylandBrowserTabId(item.appId, hostMode)) {
                  if (!latestBrowserItem || item.updatedAt >= latestBrowserItem.updatedAt) {
                    latestBrowserItem = item;
                  }
                } else {
                  pendingAgentLayouts.set(item.key, item);
                }
              }
              if (latestBrowserItem) {
                if (latestBrowserItem.layout === 'maximize') {
                  setBrowserMaximized(true);
                } else {
                  setBrowserMaximized(false);
                  setBrowserRect(resolveHydratedRect(latestBrowserItem, vp, false));
                }
                requestAnimationFrame(() => fitActiveBrowserTabRef.current(true));
                window.setTimeout(() => {
                  if (!cancelled) fitActiveBrowserTabRef.current(true);
                }, 320);
              }
              applyPendingAgentLayouts(wl);
            }

            // Raise and focus whichever window the Agent was actively operating before handoff
            // (works identically for in-place handoff, fresh tabs, and page reloads).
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
                const handoffTabId = parseHostedWaylandBrowserTabId(targetVw.appId, hostMode);
                if (handoffTabId) {
                  lastServerActiveTabIdRef.current = handoffTabId;
                  browserActiveTabIdRef.current = handoffTabId;
                  setBrowserActiveTabId(handoffTabId);
                  focusActiveBrowserSurface(handoffTabId);
                } else {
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
    const wsUrl = `${protocol}://${window.location.host}/ws/display?clientId=${encodeURIComponent(clientId)}`;

    const publish = (wl: Wland) => {
      if (cancelled) return;
      const list = withHostBrowserWindowEntry(
        syncAllWindows(
          wl,
          appsRef.current,
          controlStateRef.current,
          agentBusyRef.current,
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
          buildBrowserBridge(),
          redirectedFilesKeysRef.current,
          (nativeId) => onRedirectNativeAppRef.current?.(nativeId),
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
              requestAnimationFrame(() => {
                if (!cancelled) fitActiveBrowserTabRef.current(true);
              });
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
      return computeSnapRect(dragSnapZone, vp);
    }
    return {
      x: MAXIMIZE_SIDE_INSET,
      y: MAXIMIZE_TOP_OFFSET,
      width: Math.max(200, vp.width - MAXIMIZE_SIDE_INSET * 2),
      height: Math.max(200, vp.height - MAXIMIZE_TOP_OFFSET - DOCK_CLEARANCE),
    };
  })();

  // Merge live Wayland browser tabs with CDP-enriched /api/browser/tabs metadata
  const mergedBrowserTabs: BrowserTabItem[] = (() => {
    if (hostBrowser.isHostBrowserMode) return apiBrowserTabs;
    const apiById = new Map(apiBrowserTabs.map((t) => [t.id, t]));
    const out: BrowserTabItem[] = [];
    const seen = new Set<string>();
    for (const apiTab of apiBrowserTabs) {
      if (liveBrowserTabs.length === 0 || liveBrowserTabs.some((l) => l.id === apiTab.id)) {
        out.push(apiTab);
        seen.add(apiTab.id);
      }
    }
    for (const live of liveBrowserTabs) {
      if (seen.has(live.id)) continue;
      const fromApi = apiById.get(live.id);
      out.push(
        fromApi ?? {
          id: live.id,
          appId: live.appId,
          title: live.title || 'Chromium',
          url: '',
          canGoBack: false,
          canGoForward: false,
        },
      );
    }
    return out;
  })();

  const hasBrowserWindow = hostBrowser.isHostBrowserMode
    ? apiBrowserTabs.length > 0
    : liveBrowserTabs.length > 0;

  useEffect(() => {
    if (!hostBrowser.isHostBrowserMode) return;
    publishCurrent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hostBrowser.isHostBrowserMode,
    apiBrowserTabs,
    browserActiveTabId,
    browserMinimized,
    browserMaximized,
    browserFocused,
    browserYielded,
  ]);

  // Poll /api/browser/tabs while Hi0 Browser is visible so titles, URLs, and history stay fresh
  useEffect(() => {
    if (!hasBrowserWindow || browserMinimized) return;
    void refreshBrowserTabsRef.current();
    const intervalMs = isAgentControl ? 900 : 1500;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || browserMinimizedRef.current) return;
      void refreshBrowserTabsRef.current();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [hasBrowserWindow, browserMinimized, liveBrowserTabs.length, hostBrowser.isHostBrowserMode, isAgentControl]);

  // Re-sync Wayland tab mounting and fit guest Chromium whenever Hi0BrowserWindow mounts,
  // switches tabs, exits minimization, or finishes Wayland sync.
  useEffect(() => {
    if (hostBrowser.isHostBrowserMode) return;
    if (!hasBrowserWindow || browserMinimized) {
      browserViewportSizeRef.current = null;
      return;
    }
    const raf = requestAnimationFrame(() => {
      publishCurrent();
      fitActiveBrowserTabRef.current(true);
    });
    return () => cancelAnimationFrame(raf);
  }, [hasBrowserWindow, browserActiveTabId, browserMinimized, browserMaximized, liveBrowserTabs.length, linkStatus, hostBrowser.isHostBrowserMode]);

  const fitActiveBrowserTab = (force = false, tabIdOverride?: string | null) => {
    if (hostBrowser.isHostBrowserModeRef.current) return;
    if (isAgentControlRef.current) return;
    if (document.visibilityState !== 'visible') return;
    if (!force && clientId !== 'mcp-console' && !document.hasFocus()) return;
    const wl = wlandRef.current;
    const vpEl = browserViewportRef.current;
    const measured =
      vpEl && vpEl.clientWidth >= 240 && vpEl.clientHeight >= 160
        ? { width: Math.round(vpEl.clientWidth), height: Math.round(vpEl.clientHeight) }
        : null;
    const size = browserViewportSizeRef.current ?? measured;
    if (!wl || !size || size.width < 240 || size.height < 160) return;
    if (!browserViewportSizeRef.current && measured) {
      browserViewportSizeRef.current = measured;
    }
    const activeId = tabIdOverride ?? browserActiveTabIdRef.current ?? liveBrowserTabs[0]?.id;
    const vw =
      wl.view.windows().find((v) => parseHostedWaylandBrowserTabId(v.appId, false) === activeId) ??
      wl.view.windows().find((v) => parseHostedWaylandBrowserTabId(v.appId, false) !== null);
    if (!vw) return;
    if (
      vw.maximized ||
      vw.fullscreen ||
      Math.abs(vw.element.offsetWidth - size.width) > 2 ||
      Math.abs(vw.element.offsetHeight - size.height) > 2
    ) {
      // Hosted browser tabs size to Hi0BrowserWindow's viewport; Wayland xdg_toplevel ignores
      // requestResize while maximized/fullscreen, so clear those flags before resizing.
      if (vw.maximized) {
        wl.engine.setMaximized(vw.conn, vw.surface, false);
      }
      if (vw.fullscreen) {
        wl.engine.setFullscreen(vw.conn, vw.surface, false);
      }
      wl.engine.requestResize(vw.conn, vw.surface, size.width, size.height);
    }
  };
  fitActiveBrowserTabRef.current = fitActiveBrowserTab;

  // Re-fit active browser tab cleanly when this viewer regains window focus or tab visibility
  useEffect(() => {
    if (!hasBrowserWindow || hostBrowser.isHostBrowserMode) return;
    const onWinFocus = () => {
      fitActiveBrowserTab(true);
    };
    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        requestAnimationFrame(() => {
          publishCurrent();
          fitActiveBrowserTab(true);
        });
      }
    };
    window.addEventListener('focus', onWinFocus);
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      window.removeEventListener('focus', onWinFocus);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [hasBrowserWindow, hostBrowser.isHostBrowserMode]);

  const handleBrowserViewportResize = (width: number, height: number) => {
    const prev = browserViewportSizeRef.current;
    browserViewportSizeRef.current = { width, height };
    if (hostBrowser.isHostBrowserModeRef.current) return;
    if (prev && prev.width === width && prev.height === height) return;
    fitActiveBrowserTab(false);
  };

  const handleBrowserSelectTab = (tabId: string) => {
    userPickedBrowserTabRef.current = true;
    lastServerActiveTabIdRef.current = tabId;
    setBrowserActiveTabId(tabId);
    browserActiveTabIdRef.current = tabId;
    focusActiveBrowserSurface(tabId);
    requestAnimationFrame(() => {
      publishCurrent();
      if (!hostBrowser.isHostBrowserModeRef.current) fitActiveBrowserTab(true, tabId);
    });
    void fetch('/api/browser/tabs/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId }),
    })
      .then(() => refreshBrowserTabsRef.current())
      .catch(() => null);
  };

  const handleBrowserNewTab = (url?: string): Promise<boolean> => {
    clearBrowserClosingState();
    browserClosingIdsRef.current.clear();
    return fetch('/api/browser/tabs/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(url ? { url } : {}),
    })
      .then((r) => (r.ok ? r.json() : { ok: false }))
      .then((data: { ok?: boolean; tab?: BrowserTabItem; tabs?: BrowserTabItem[]; activeTabId?: string | null }) => {
        if (data.ok === false) return false;
        if (data.tab?.id) browserClosingIdsRef.current.delete(data.tab.id);
        const nextTabs = Array.isArray(data.tabs)
          ? data.tabs.filter((t) => !browserClosingIdsRef.current.has(t.id))
          : data.tab
            ? [...apiBrowserTabsRef.current.filter((t) => t.id !== data.tab!.id), data.tab]
            : apiBrowserTabsRef.current;
        const nextActiveId = data.tab?.id ?? data.activeTabId ?? nextTabs[0]?.id ?? null;
        if (nextActiveId) {
          userPickedBrowserTabRef.current = true;
          lastServerActiveTabIdRef.current = nextActiveId;
        }
        if (hostBrowser.isHostBrowserModeRef.current) {
          applyHostBrowserTabs(nextTabs, nextActiveId, true);
          focusActiveBrowserSurface(nextActiveId);
          if (!Array.isArray(data.tabs)) void refreshBrowserTabsRef.current();
        } else {
          if (Array.isArray(data.tabs)) setApiBrowserTabs(nextTabs);
          if (nextActiveId) {
            setBrowserActiveTabId(nextActiveId);
            browserActiveTabIdRef.current = nextActiveId;
          }
          requestAnimationFrame(() => publishCurrent());
        }
        return true;
      })
      .catch(() => false);
  };

  const openHostBrowserRef = useRef<() => Promise<boolean>>(async () => false);
  openHostBrowserRef.current = async () => {
    if (!hostBrowser.isHostBrowserModeRef.current) return false;
    clearBrowserClosingState();
    browserClosingIdsRef.current.clear();
    if (apiBrowserTabsRef.current.length > 0) {
      buildBrowserBridge().onRestoreBrowser();
      return true;
    }
    return handleBrowserNewTab();
  };

  useEffect(() => {
    if (!hostBrowser.isHostBrowserMode) {
      onHostBrowserOpenReadyRef.current?.(null);
      return;
    }
    const open = () => openHostBrowserRef.current();
    onHostBrowserOpenReadyRef.current?.(open);
    return () => onHostBrowserOpenReadyRef.current?.(null);
  }, [hostBrowser.isHostBrowserMode]);

  const handleBrowserCloseTab = (tabId: string) => {
    const remainingTabs = mergedBrowserTabs.filter((t) => t.id !== tabId);
    if (remainingTabs.length === 0) {
      buildBrowserBridge().onCloseBrowser();
      return;
    }

    // Immediately suppress & hide the closed tab so it never flashes back while Chromium tears it down
    browserClosingIdsRef.current.add(tabId);
    const wl = wlandRef.current;
    if (wl && !hostBrowser.isHostBrowserModeRef.current) {
      for (const w of wl.windows()) {
        if (parseHostedWaylandBrowserTabId(w.appId, false) === tabId) {
          browserTabVisibleRef.current.set(w.key, false);
          try {
            w.setVisible(false);
            w.close();
          } catch {
            // Ignore
          }
        }
      }
    }

    const closingIdx = mergedBrowserTabs.findIndex((t) => t.id === tabId);
    const nextActiveId =
      browserActiveTabIdRef.current === tabId
        ? (remainingTabs[Math.min(Math.max(closingIdx, 0), remainingTabs.length - 1)]?.id ?? null)
        : browserActiveTabIdRef.current;

    setApiBrowserTabs((prev) => {
      const next = prev.filter((t) => t.id !== tabId);
      apiBrowserTabsRef.current = next;
      return next;
    });
    setLiveBrowserTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (nextActiveId !== browserActiveTabIdRef.current) {
      setBrowserActiveTabId(nextActiveId);
      browserActiveTabIdRef.current = nextActiveId;
    }
    requestAnimationFrame(() => {
      publishCurrent();
      if (nextActiveId && !hostBrowser.isHostBrowserModeRef.current) fitActiveBrowserTab(true, nextActiveId);
    });

    void fetch('/api/browser/tabs/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId }),
    })
      .then((r) => r.json())
      .then((data: { ok?: boolean; activeTabId?: string | null; tabs?: BrowserTabItem[] }) => {
        if (data.ok !== false && !browserClosingAllRef.current) {
          if (Array.isArray(data.tabs)) {
            if (!data.tabs.some((t) => t.id === tabId)) browserClosingIdsRef.current.delete(tabId);
            const nextTabs = data.tabs.filter((t) => !browserClosingIdsRef.current.has(t.id));
            setApiBrowserTabs(nextTabs);
            apiBrowserTabsRef.current = nextTabs;
          }
          requestAnimationFrame(() => publishCurrent());
        }
      })
      .catch(() => null);
  };

  const handleBrowserNavigate = (tabId: string, url: string) => {
    void fetch('/api/browser/tabs/navigate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId, url }),
    })
      .then(() => {
        window.setTimeout(() => void refreshBrowserTabsRef.current(), 350);
        window.setTimeout(() => void refreshBrowserTabsRef.current(), 1200);
      })
      .catch(() => null);
  };

  const handleBrowserHistory = (tabId: string, action: 'back' | 'forward' | 'reload') => {
    void fetch('/api/browser/tabs/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId, action }),
    })
      .then(() => {
        window.setTimeout(() => void refreshBrowserTabsRef.current(), 350);
      })
      .catch(() => null);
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

  const isAgentWorking = Boolean(agentIdentity?.working || agentBusy);
  const hasNarration = isAgentWorking || agentRecentSteps.length > 0;
  const activeAgentLabel = agentIdentity?.label?.trim() || '';
  const activeAgentColor = agentIdentity?.color || '';

  const hostBrowserHighlight = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: hostBrowser.isHostBrowserMode,
    browserVisible: hasBrowserWindow && !browserMinimized && !browserYielded,
    isAgentControl,
    actionHighlight,
    targetsNonBrowserWayland: Boolean(
      actionHighlight?.windowKey &&
        actionHighlight.windowKey !== BROWSER_CAPSULE_KEY &&
        wlandRef.current?.view
          .windows()
          .some(
            (v) =>
              v.key === actionHighlight.windowKey &&
              !parseHostedWaylandBrowserTabId(v.appId, hostBrowser.isHostBrowserMode),
          ),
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
    const activeBrowserEntry =
      liveBrowserTabs.find((item) => item.id === browserActiveTabId) ?? liveBrowserTabs[0] ?? null;

    const matchedBrowser =
      !hostBrowser.isHostBrowserMode && hasBrowserWindow && !browserMinimized
        ? (targetKey
            ? liveBrowserTabs.find((item) => item.key === targetKey)
            : activeBrowserEntry) ?? null
        : null;

    if (matchedBrowser && browserViewportRef.current) {
      const vw = allViewWins.find((v) => v.key === matchedBrowser.key);
      const surfW = vw?.element.offsetWidth || 0;
      const surfH = vw?.element.offsetHeight || 0;
      const vpW = browserViewportRef.current.clientWidth;
      const vpH = browserViewportRef.current.clientHeight;
      if (surfW > 0 && surfH > 0 && vpW > 0 && vpH > 0) {
        const s = surfW > vpW + 2 || surfH > vpH + 2 ? Math.min(1, vpW / surfW, vpH / surfH) : 1;
        const ox = Math.max(0, Math.round((vpW - surfW * s) / 2));
        const oy = Math.max(0, Math.round((vpH - surfH * s) / 2));
        const geom = agentWindowGeoms[matchedBrowser.key];
        return {
          kind: 'browser' as const,
          highlight: actionHighlight,
          box: { left: ox, top: oy, width: Math.round(surfW * s), height: Math.round(surfH * s) },
          logicalWin: geom
            ? { x: geom.x, y: geom.y, width: geom.width, height: geom.height }
            : { x: 0, y: 0, width: surfW, height: surfH },
        };
      }
    }

    const stageEl = stageRef.current;
    if (!stageEl) return null;
    const targetVw =
      (targetKey
        ? allViewWins.find(
            (v) =>
              v.key === targetKey &&
              !parseHostedWaylandBrowserTabId(v.appId, hostBrowser.isHostBrowserMode),
          )
        : undefined) ??
      allViewWins.find(
        (v) =>
          !parseHostedWaylandBrowserTabId(v.appId, hostBrowser.isHostBrowserMode) &&
          v.element.style.display !== 'none',
      );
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
      interactive={!isAgentControl && !browserYielded}
      clientId={clientId}
      remoteViewport={hostBrowser.viewport}
      onStateChange={hostBrowser.handleStateChange}
      onAgentCursor={hostBrowser.handleAgentCursor}
      onConnectionChange={(state) => setHostBrowserConnected(state === 'connected')}
      onInteract={() => {
        focusActiveBrowserSurface();
        requestAnimationFrame(() => publishCurrent());
      }}
    />
  ) : undefined;

  const hasOpenWaylandSurfaces =
    (wlandRef.current?.windows() ?? []).some(
      (w) => !parseHostedWaylandBrowserTabId(w.appId, hostBrowser.isHostBrowserMode),
    ) ||
    apps.some((a) => a.running && a.id !== 'chromium');
  const hideWaylandDisplayPill = shouldHideWaylandStatusPill({
    isHostBrowserMode: hostBrowser.isHostBrowserMode,
    browserVisible: hasBrowserWindow && !browserMinimized && !browserYielded,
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
              tabs={mergedBrowserTabs}
              activeTabId={browserActiveTabId}
              rect={browserRect}
              maximized={browserMaximized}
              pinned={browserPinned}
              focused={browserFocused}
              yielded={browserYielded}
              zIndex={browserZIndex}
              viewportRef={browserViewportRef}
              viewportSlot={hostBrowserViewportSlot}
              viewportOverlay={browserViewportOverlay}
              onFocus={() => {
                focusActiveBrowserSurface();
                if (hostBrowser.isHostBrowserMode) {
                  requestAnimationFrame(() => publishCurrent());
                } else {
                  fitActiveBrowserTab(true);
                }
              }}
              onRectChange={(next) => {
                userPositionedBrowserRef.current = true;
                setBrowserRect(next);
              }}
              onToggleMaximize={() => setBrowserMaximized((v) => !v)}
              onMinimize={() => buildBrowserBridge().onMinimizeBrowser()}
              onCloseAll={() => buildBrowserBridge().onCloseBrowser()}
              onOpenCapsule={(anchor) => toggleCapsuleStable(BROWSER_CAPSULE_KEY, anchor)}
              onSelectTab={handleBrowserSelectTab}
              onNewTab={(url) => {
                void handleBrowserNewTab(url);
              }}
              onCloseTab={handleBrowserCloseTab}
              onNavigate={handleBrowserNavigate}
              onHistory={handleBrowserHistory}
              onViewportResize={handleBrowserViewportResize}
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
                      void fetch('/api/system/bootstrap/install-apple-container', { method: 'POST' })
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
