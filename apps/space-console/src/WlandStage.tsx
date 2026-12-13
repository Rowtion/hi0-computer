import { useCallback, useEffect, useRef, useState } from 'react';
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
  computeSnapRect,
  LAYOUT_INSETS,
  type SnapSide,
  type ViewportSize,
  type WindowRect,
} from './window-layout';
import {
  Hi0BrowserWindow,
  type BrowserRect,
  type BrowserTabItem,
} from './components/Hi0BrowserWindow';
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

interface AgentStageWindow {
  key: string;
  appId: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  floating?: boolean;
  parentKey?: string | null;
  order: number;
  commitSeq: number;
}

interface AgentStageState {
  viewport: { width: number; height: number };
  focusedKey: string | null;
  commitSeq: number;
  windows: AgentStageWindow[];
}

const TITLEBAR_HEIGHT = 34;
const DOCK_CLEARANCE = 96;
const MAXIMIZE_TOP_OFFSET = 60;
const MAXIMIZE_SIDE_INSET = 12;
const BROWSER_CAPSULE_KEY = '__hi0_browser__';
const BROWSER_TAB_APP_ID_RE = /^chrome-127\.0\.0\.1__browser_t_([a-z0-9_-]+)-Default$/i;

function parseBrowserTabId(appId: string | undefined): string | null {
  const m = (appId ?? '').trim().match(BROWSER_TAB_APP_ID_RE);
  return m ? m[1] : null;
}

interface BrowserSyncBridge {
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
): void {
  const el = viewWin.element;
  const hasChrome = !viewWin.fullscreen;
  el.classList.add('hi0-window');
  el.dataset.decorated = String(hasChrome);
  el.dataset.clientDecorated = String(!viewWin.decorated);
  delete el.dataset.chromeStyle;
  el.dataset.maximized = String(viewWin.maximized);
  el.dataset.fullscreen = String(viewWin.fullscreen);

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

  if (initializedKnownKeys.current) {
    const visibleEntries = entries.filter(
      (e) => !parseBrowserTabId(e.appId) && !e.minimized && !hiddenKeys.has(e.key),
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

  // Ensure BROWSER_CAPSULE_KEY claims its initial base z-index BEFORE standalone windows
  // so standalone apps (like Canvas or VS Code) opened after the browser don't get buried behind it.
  if (
    browserBridge &&
    wl.view.windows().some((vw) => {
      const tid = parseBrowserTabId(vw.appId);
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
    const browserTabId = parseBrowserTabId(vw.appId);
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

    const isHidden = Boolean(raw?.minimized) || hiddenKeys.has(vw.key);
    const isFocused =
      !zCoord.nativeFocused &&
      !isHidden &&
      (Boolean(raw?.focused) || (!anyFocused && vw.key === lastFocusedRef.current));
    const isPinned = pinnedKeys.has(vw.key);
    const baseZ = zCoord.getOrAssignKey(vw.key, wasInitialized && !isHidden);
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
    );
    vw.element.style.zIndex = String(zCoord.effectiveZ(baseZ, isPinned));
    vw.element.style.display = isHidden ? 'none' : '';
    vw.element.dataset.minimized = String(isHidden);
    vw.element.dataset.focused = String(isFocused);
    vw.element.dataset.pinned = String(isPinned);
    vw.element.dataset.controlState = controlState;
    const isAgentExecuting = Boolean(agentBusy && isFocused);
    vw.element.dataset.agentActive = String(isAgentExecuting);
    vw.element.dataset.agentBusy = String(isAgentExecuting);
  }

  // Mount active Hi0 Browser tab inside Hi0BrowserWindow's viewport & throttle hidden tabs
  let visibleBrowserTabs = liveBrowserTabs;
  if (browserBridge) {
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
      const prevVis = browserBridge.tabVisibleMap.get(item.key);
      if (prevVis !== isActive) {
        browserBridge.tabVisibleMap.set(item.key, isActive);
        try {
          wl.engine.setVisible(item.vw.conn, item.vw.surface, isActive);
        } catch {
          // Ignore closing surface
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
      } else {
        if (isClosing && hostEl && item.vw.element.parentElement !== hostEl) {
          hostEl.appendChild(item.vw.element);
        }
        item.vw.element.style.display = 'none';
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
    .filter((entry) => !parseBrowserTabId(entry.appId))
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

  if (visibleBrowserTabs.length > 0 && browserBridge) {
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
  const [browserZIndex, setBrowserZIndex] = useState(100);
  const [browserRect, setBrowserRect] = useState<BrowserRect>(() => {
    const w = Math.min(1120, Math.max(760, window.innerWidth - 64));
    const h = Math.min(640, Math.max(460, window.innerHeight - 168));
    return {
      x: Math.max(20, Math.round((window.innerWidth - w) / 2)),
      y: 78,
      width: w,
      height: h,
    };
  });

  const browserActiveTabIdRef = useRef(browserActiveTabId);
  const browserMinimizedRef = useRef(browserMinimized);
  const browserMaximizedRef = useRef(browserMaximized);
  const browserPinnedRef = useRef(browserPinned);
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
  apiBrowserTabsRef.current = apiBrowserTabs;
  liveBrowserTabsRef.current = liveBrowserTabs;

  const clearBrowserClosingState = () => {
    browserClosingAllRef.current = false;
    if (browserClosingAllTimerRef.current !== null) {
      window.clearTimeout(browserClosingAllTimerRef.current);
      browserClosingAllTimerRef.current = null;
    }
  };

  const refreshBrowserTabsRef = useRef<() => Promise<void>>(async () => {});
  refreshBrowserTabsRef.current = async () => {
    if (browserClosingAllRef.current) return;
    try {
      const res = await fetch('/api/browser/tabs');
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        activeTabId?: string | null;
        tabs?: BrowserTabItem[];
      };
      if (browserClosingAllRef.current) return;
      if (data.ok && Array.isArray(data.tabs)) {
        const filtered = data.tabs.filter((t) => !browserClosingIdsRef.current.has(t.id));
        setApiBrowserTabs(filtered);
        if (data.activeTabId && !browserClosingIdsRef.current.has(data.activeTabId)) {
          const prevServerActive = lastServerActiveTabIdRef.current;
          const isInitialSync = prevServerActive === null;
          const serverChanged = prevServerActive !== null && prevServerActive !== data.activeTabId;
          lastServerActiveTabIdRef.current = data.activeTabId;
          const shouldAdoptServer =
            (serverChanged || (isInitialSync && !userPickedBrowserTabRef.current)) &&
            filtered.some((t) => t.id === data.activeTabId);
          setBrowserActiveTabId((prev) => {
            if (shouldAdoptServer) {
              browserActiveTabIdRef.current = data.activeTabId ?? null;
              return data.activeTabId ?? null;
            }
            if (prev && filtered.some((t) => t.id === prev)) return prev;
            return data.activeTabId ?? filtered[0]?.id ?? null;
          });
          if (shouldAdoptServer && !isAgentControlRef.current) {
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
    const nextZ = raiseWindowKey(BROWSER_CAPSULE_KEY, null, browserPinnedRef.current, true);
    setBrowserZIndex(nextZ);
    setBrowserFocused(true);
    if (!wl) return;
    const targetTabId = tabId ?? browserActiveTabIdRef.current;
    const tabWin =
      wl
        .windows()
        .find((w) => parseBrowserTabId(w.appId) === targetTabId) ??
      wl.windows().find((w) => parseBrowserTabId(w.appId) !== null);
    if (tabWin) {
      tabWin.setVisible(true);
      if (tabWin.minimized) tabWin.restore();
      tabWin.raise();
    }
  };

  const buildBrowserBridge = (): BrowserSyncBridge => ({
    viewportEl: browserViewportRef.current,
    activeTabId: browserActiveTabIdRef.current,
    minimized: browserMinimizedRef.current,
    maximized: browserMaximizedRef.current,
    viewportSize: browserViewportSizeRef.current,
    closingTabIds: browserClosingIdsRef.current,
    closingAll: browserClosingAllRef.current,
    tabVisibleMap: browserTabVisibleRef.current,
    onClearClosingState: clearBrowserClosingState,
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
      const wl = wlandRef.current;
      if (wl) {
        for (const w of wl.windows()) {
          if (parseBrowserTabId(w.appId)) {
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
      if (wl) {
        const vwByKey = new Map(wl.view.windows().map((vw) => [vw.key, vw]));
        for (const w of wl.windows()) {
          const tid = parseBrowserTabId(w.appId);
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
      setLiveBrowserTabs([]);
      setBrowserActiveTabId(null);
      setBrowserMinimized(false);
      browserMinimizedRef.current = false;
      browserActiveTabIdRef.current = null;

      void fetch('/api/browser/close-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .catch(() => null)
        .finally(() => {
          requestAnimationFrame(() => publishCurrent());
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
        return {
          key: w.key,
          appId: w.appId,
          title: w.title,
          focused: w.focused,
          minimized: w.minimized,
          maximized: w.maximized,
          fullscreen: w.fullscreen,
          pinned: pinnedKeysRef.current.has(w.key),
          x: el?.offsetLeft ?? 0,
          y: el?.offsetTop ?? 0,
          width: el?.offsetWidth ?? 0,
          height: el?.offsetHeight ?? 0,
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

  const publishCurrent = () => {
    const wl = wlandRef.current;
    if (!wl) return;
    const list = syncAllWindows(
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
    );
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
  const lastAgentFocusedKeyRef = useRef<string | null>(null);
  const [agentStage, setAgentStage] = useState<AgentStageState | null>(null);
  const agentStageRef = useRef<AgentStageState | null>(null);
  agentStageRef.current = agentStage;
  const pullAgentStageRef = useRef<(() => void) | null>(null);
  const [agentStageHandoff, setAgentStageHandoff] = useState<'idle' | 'holding' | 'fading'>('idle');
  const [liveSurfaceCount, setLiveSurfaceCount] = useState(0);
  const [windowPreviews, setWindowPreviews] = useState<Record<string, string>>({});
  const [windowPreviewAspects, setWindowPreviewAspects] = useState<Record<string, number>>({});
  const windowPreviewMetaRef = useRef<Map<string, { seq: number; url: string }>>(new Map());
  const [stageViewport, setStageViewport] = useState<ViewportSize>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  const clearAgentStagePreviews = useCallback(() => {
    for (const item of windowPreviewMetaRef.current.values()) {
      URL.revokeObjectURL(item.url);
    }
    windowPreviewMetaRef.current.clear();
    setWindowPreviews({});
    setWindowPreviewAspects({});
    setAgentStage(null);
    setAgentStageHandoff('idle');
  }, []);

  useEffect(() => {
    return () => {
      for (const item of windowPreviewMetaRef.current.values()) {
        URL.revokeObjectURL(item.url);
      }
      windowPreviewMetaRef.current.clear();
    };
  }, []);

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

  useEffect(() => {
    if (isAgentControl) {
      wasAgentControlRef.current = true;
      userPickedBrowserTabRef.current = false;
    }
  }, [isAgentControl]);

  useEffect(() => {
    if (!isAgentControl) {
      // Carry the Agent Stage's active window/tab seamlessly into Human Mode (e.g. Co-draw handoff)
      const stageSnap = agentStageRef.current;
      if (stageSnap?.focusedKey) {
        lastAgentFocusedKeyRef.current = stageSnap.focusedKey;
        const focusedStageWin = stageSnap.windows.find((w) => w.key === stageSnap.focusedKey);
        const focusedTabId = focusedStageWin ? parseBrowserTabId(focusedStageWin.appId) : null;
        if (focusedTabId && !browserClosingIdsRef.current.has(focusedTabId)) {
          lastServerActiveTabIdRef.current = focusedTabId;
          browserActiveTabIdRef.current = focusedTabId;
          setBrowserActiveTabId(focusedTabId);
        }
      }
      // Hold the last rendered Agent Stage previews as a zero-flicker bridge while
      // the live Wayland WebSocket reconnects and paints its first interactive frame.
      if ((agentStageRef.current?.windows.length ?? 0) > 0 && windowPreviewMetaRef.current.size > 0) {
        setAgentStageHandoff((cur) => (cur === 'idle' ? 'holding' : cur));
      } else {
        clearAgentStagePreviews();
      }
      return;
    }

    setAgentStageHandoff('idle');
    setLiveSurfaceCount(0);

    let cancelled = false;
    let inFlight = false;

    const pullStage = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch('/api/agent/stage', { cache: 'no-store' });
        if (cancelled || !res.ok) return;
        const data = (await res.json()) as {
          ok?: boolean;
          active?: boolean;
          viewport?: { width: number; height: number };
          focusedKey?: string | null;
          commitSeq?: number;
          windows?: AgentStageWindow[];
        };
        if (cancelled || !data.ok || !data.active) {
          setAgentStage(null);
          return;
        }
        const wins = Array.isArray(data.windows) ? data.windows : [];
        const liveKeys = new Set(wins.map((w) => w.key));
        setAgentStage({
          viewport: data.viewport ?? { width: 1280, height: 800 },
          focusedKey: data.focusedKey ?? null,
          commitSeq: data.commitSeq ?? 0,
          windows: wins,
        });

        // Prune closed windows from preview cache
        let cacheDirty = false;
        for (const [k, meta] of windowPreviewMetaRef.current.entries()) {
          if (!liveKeys.has(k)) {
            URL.revokeObjectURL(meta.url);
            windowPreviewMetaRef.current.delete(k);
            cacheDirty = true;
          }
        }

        // Fetch updated PNGs for windows whose commitSeq advanced or have no cached frame yet
        await Promise.all(
          wins.map(async (win) => {
            const cached = windowPreviewMetaRef.current.get(win.key);
            if (cached && cached.seq === win.commitSeq) return;
            try {
              const imgRes = await fetch(
                `/api/agent/window-preview.png?key=${encodeURIComponent(win.key)}&seq=${win.commitSeq}`,
                { cache: 'no-store' },
              );
              if (cancelled || imgRes.status === 204 || !imgRes.ok) return;
              const blob = await imgRes.blob();
              if (cancelled || blob.size === 0) return;
              const nextUrl = URL.createObjectURL(blob);
              const prevUrl = cached?.url;
              windowPreviewMetaRef.current.set(win.key, { seq: win.commitSeq, url: nextUrl });
              cacheDirty = true;
              if (prevUrl) {
                window.setTimeout(() => URL.revokeObjectURL(prevUrl), 180);
              }
            } catch {
              // Ignore transient per-window fetch errors
            }
          }),
        );

        if (!cancelled && cacheDirty) {
          const nextMap: Record<string, string> = {};
          for (const [k, meta] of windowPreviewMetaRef.current.entries()) {
            nextMap[k] = meta.url;
          }
          setWindowPreviews(nextMap);
        }
      } catch {
        // Ignore transient network errors while polling
      } finally {
        inFlight = false;
      }
    };

    pullAgentStageRef.current = () => {
      void pullStage();
    };
    void pullStage();
    const id = window.setInterval(() => void pullStage(), 110);
    return () => {
      cancelled = true;
      pullAgentStageRef.current = null;
      window.clearInterval(id);
    };
  }, [isAgentControl, clearAgentStagePreviews]);

  // Smoothly crossfade out the frozen Agent Stage curtain once live Wayland surfaces are synced & painted.
  useEffect(() => {
    if (isAgentControl || agentStageHandoff === 'idle') return;
    if (agentStageHandoff === 'holding') {
      const expectedCount = agentStage?.windows.length ?? 0;
      const ready = linkStatus === 'synced' && (expectedCount === 0 || liveSurfaceCount > 0);
      if (ready) {
        let raf1 = 0;
        let raf2 = 0;
        const timer = window.setTimeout(() => {
          raf1 = window.requestAnimationFrame(() => {
            raf2 = window.requestAnimationFrame(() => {
              setAgentStageHandoff('fading');
            });
          });
        }, 180);
        return () => {
          window.clearTimeout(timer);
          if (raf1) window.cancelAnimationFrame(raf1);
          if (raf2) window.cancelAnimationFrame(raf2);
        };
      }
      // Safety ceiling so the handoff curtain can never linger if reconnect stalls
      const fallback = window.setTimeout(() => {
        setAgentStageHandoff('fading');
      }, 3600);
      return () => window.clearTimeout(fallback);
    }

    // agentStageHandoff === 'fading'
    const cleanupTimer = window.setTimeout(() => {
      clearAgentStagePreviews();
    }, 230);
    return () => window.clearTimeout(cleanupTimer);
  }, [
    isAgentControl,
    agentStageHandoff,
    linkStatus,
    liveSurfaceCount,
    agentStage?.windows.length,
    clearAgentStagePreviews,
  ]);

  useEffect(() => {
    const count = isAgentControl ? (agentStage?.windows.length ?? 0) : 0;
    onAgentStageCountChange?.(count);
  }, [isAgentControl, agentStage?.windows.length, onAgentStageCountChange]);

  useEffect(() => {
    if (!isAgentControl) return;
    const targetKey = actionHighlight?.windowKey;
    if (targetKey && targetKey !== agentStageRef.current?.focusedKey) {
      pullAgentStageRef.current?.();
    }
  }, [isAgentControl, actionHighlight?.windowKey]);

  const handleFocusAgentWindow = (key: string) => {
    void fetch('/api/agent/stage/focus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { ok?: boolean; viewport?: { width: number; height: number }; focusedKey?: string | null; commitSeq?: number; windows?: AgentStageWindow[] } | null) => {
        if (data?.ok && Array.isArray(data.windows)) {
          setAgentStage({
            viewport: data.viewport ?? { width: 1280, height: 800 },
            focusedKey: data.focusedKey ?? key,
            commitSeq: data.commitSeq ?? 0,
            windows: data.windows,
          });
        }
      })
      .catch(() => null);
  };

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

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !hasEverBeenReady || isAgentControl) return;

    let cancelled = false;
    let instance: Wland | null = null;
    let retryTimer: number | undefined;
    let resizeObserver: ResizeObserver | null = null;
    initializedKnownKeysRef.current = false;
    knownKeysRef.current.clear();
    pendingSnapsRef.current.clear();
    setLinkStatus('connecting');
    setTakenOver(false);

    const syncBounds = (wl: Wland) => {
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
      for (const [layoutKey, item] of Array.from(pendingAgentLayouts.entries())) {
        const targetNorm = (item.appId || '').trim().toLowerCase();
        const vw =
          viewWins.find((v) => !parseBrowserTabId(v.appId) && v.key === item.key) ??
          (targetNorm
            ? viewWins.find(
                (v) =>
                  !parseBrowserTabId(v.appId) && (v.appId || '').trim().toLowerCase() === targetNorm,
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
            if (layoutWins.length > 0) {
              const vp = getStageViewport(el);
              let latestBrowserItem: HubManualWindowLayout | null = null;
              pendingAgentLayouts.clear();
              for (const item of layoutWins) {
                if (parseBrowserTabId(item.appId)) {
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
                const handoffTabId = parseBrowserTabId(targetVw.appId);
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
      const list = syncAllWindows(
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
            if (wasAgentControlRef.current) {
              wasAgentControlRef.current = false;
              const vp = getStageViewport(el);
              let cascadeIdx = 0;
              for (const vw of instance.view.windows()) {
                if (parseBrowserTabId(vw.appId) || vw.maximized || vw.fullscreen) continue;
                const rawLeft = parseFloat(vw.element.style.left);
                const rawTop = parseFloat(vw.element.style.top);
                const winW = vw.element.offsetWidth || 720;
                const winH = vw.element.offsetHeight || 520;
                const maxW = Math.max(420, vp.width - 32);
                const maxH = Math.max(320, vp.height - 156);
                const needsResize = winW > maxW || winH > maxH;
                const clampedW = Math.min(winW, maxW);
                const clampedH = Math.min(winH, maxH);
                const offscreen =
                  !Number.isFinite(rawLeft) ||
                  rawLeft < 8 ||
                  rawLeft + clampedW > vp.width - 8;
                const safeTop = Number.isFinite(rawTop) ? Math.max(58, Math.min(vp.height - 180, rawTop)) : 58 + cascadeIdx * 24;
                const safeLeft = offscreen
                  ? Math.max(16, Math.min(vp.width - clampedW - 16, 24 + cascadeIdx * 28))
                  : rawLeft;
                if (offscreen || safeTop !== rawTop) {
                  vw.element.style.left = `${safeLeft}px`;
                  vw.element.style.top = `${safeTop}px`;
                  instance.engine.setWindowPosition(vw.conn, vw.surface, safeLeft, safeTop);
                  cascadeIdx += 1;
                }
                if (needsResize) {
                  instance.engine.requestResize(vw.conn, vw.surface, clampedW, clampedH);
                }
              }
            }
            publish(instance);
            hydrateManualLayouts(instance);
            const liveWins = instance.windows();
            const handoffKey =
              lastAgentFocusedKeyRef.current ??
              liveWins.find((w) => w.focused && !w.minimized)?.key ??
              null;
            lastAgentFocusedKeyRef.current = null;
            if (handoffKey) {
              const targetVw = instance.view.windows().find((w) => w.key === handoffKey);
              if (targetVw) {
                const handoffTabId = parseBrowserTabId(targetVw.appId);
                if (handoffTabId) {
                  focusActiveBrowserSurface(handoffTabId);
                } else {
                  setBrowserFocused(false);
                  raiseWindowKey(targetVw.key, targetVw.element, pinnedKeysRef.current.has(targetVw.key), true);
                  const liveWin = liveWins.find((w) => w.key === targetVw.key);
                  if (liveWin) {
                    if (liveWin.minimized) liveWin.restore();
                    liveWin.raise();
                  }
                }
                publish(instance);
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
      onWindowsChangeRef.current?.([], { webgl: 0, canvas2d: 0 });
      instance?.dispose();
    };
  }, [hasEverBeenReady, isAgentControl, reconnectTick, clientId]);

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

  const hasBrowserWindow = !isAgentControl && liveBrowserTabs.length > 0;

  // Poll /api/browser/tabs while Hi0 Browser is visible so titles, URLs, and history stay fresh
  useEffect(() => {
    if (!hasBrowserWindow || browserMinimized) return;
    void refreshBrowserTabsRef.current();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || browserMinimizedRef.current) return;
      void refreshBrowserTabsRef.current();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [hasBrowserWindow, browserMinimized, liveBrowserTabs.length]);

  // Re-sync Wayland tab mounting whenever Hi0BrowserWindow mounts or active tab / visibility changes
  useEffect(() => {
    if (!hasBrowserWindow) return;
    const raf = requestAnimationFrame(() => publishCurrent());
    return () => cancelAnimationFrame(raf);
  }, [hasBrowserWindow, browserActiveTabId, browserMinimized, browserMaximized, liveBrowserTabs.length]);

  const fitActiveBrowserTab = (force = false, tabIdOverride?: string | null) => {
    if (document.visibilityState !== 'visible') return;
    if (!force && !document.hasFocus()) return;
    const wl = wlandRef.current;
    const size = browserViewportSizeRef.current;
    if (!wl || !size || size.width < 240 || size.height < 160) return;
    const activeId = tabIdOverride ?? browserActiveTabIdRef.current ?? liveBrowserTabs[0]?.id;
    const vw =
      wl.view.windows().find((v) => parseBrowserTabId(v.appId) === activeId) ??
      wl.view.windows().find((v) => parseBrowserTabId(v.appId) !== null);
    if (!vw) return;
    if (
      Math.abs(vw.element.offsetWidth - size.width) > 2 ||
      Math.abs(vw.element.offsetHeight - size.height) > 2
    ) {
      wl.engine.requestResize(vw.conn, vw.surface, size.width, size.height);
    }
  };
  fitActiveBrowserTabRef.current = fitActiveBrowserTab;

  // Re-fit active browser tab cleanly when this viewer regains window focus
  useEffect(() => {
    if (!hasBrowserWindow) return;
    const onWinFocus = () => {
      fitActiveBrowserTab(true);
    };
    window.addEventListener('focus', onWinFocus);
    return () => window.removeEventListener('focus', onWinFocus);
  }, [hasBrowserWindow]);

  const handleBrowserViewportResize = (width: number, height: number) => {
    const prev = browserViewportSizeRef.current;
    browserViewportSizeRef.current = { width, height };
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
      fitActiveBrowserTab(true, tabId);
    });
    void fetch('/api/browser/tabs/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId }),
    })
      .then(() => refreshBrowserTabsRef.current())
      .catch(() => null);
  };

  const handleBrowserNewTab = (url?: string) => {
    clearBrowserClosingState();
    void fetch('/api/browser/tabs/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(url ? { url } : {}),
    })
      .then((r) => r.json())
      .then((data: { ok?: boolean; tab?: BrowserTabItem; tabs?: BrowserTabItem[] }) => {
        if (data.ok) {
          if (data.tab?.id) {
            browserClosingIdsRef.current.delete(data.tab.id);
          }
          if (Array.isArray(data.tabs)) {
            setApiBrowserTabs(data.tabs.filter((t) => !browserClosingIdsRef.current.has(t.id)));
          }
          if (data.tab?.id) {
            userPickedBrowserTabRef.current = true;
            lastServerActiveTabIdRef.current = data.tab.id;
            setBrowserActiveTabId(data.tab.id);
            browserActiveTabIdRef.current = data.tab.id;
          }
          requestAnimationFrame(() => publishCurrent());
        }
      })
      .catch(() => null);
  };

  const handleBrowserCloseTab = (tabId: string) => {
    const remainingTabs = mergedBrowserTabs.filter((t) => t.id !== tabId);
    if (remainingTabs.length === 0) {
      buildBrowserBridge().onCloseBrowser();
      return;
    }

    // Immediately suppress & hide the closed tab so it never flashes back while Chromium tears it down
    browserClosingIdsRef.current.add(tabId);
    const wl = wlandRef.current;
    if (wl) {
      for (const w of wl.windows()) {
        if (parseBrowserTabId(w.appId) === tabId) {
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

    setApiBrowserTabs((prev) => prev.filter((t) => t.id !== tabId));
    setLiveBrowserTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (nextActiveId !== browserActiveTabIdRef.current) {
      setBrowserActiveTabId(nextActiveId);
      browserActiveTabIdRef.current = nextActiveId;
    }
    requestAnimationFrame(() => {
      publishCurrent();
      if (nextActiveId) fitActiveBrowserTab(true, nextActiveId);
    });

    void fetch('/api/browser/tabs/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tabId }),
    })
      .then((r) => r.json())
      .then((data: { ok?: boolean; activeTabId?: string | null; tabs?: BrowserTabItem[] }) => {
        if (data.ok && !browserClosingAllRef.current) {
          if (Array.isArray(data.tabs)) {
            setApiBrowserTabs(data.tabs.filter((t) => !browserClosingIdsRef.current.has(t.id)));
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
    if (!cap || !wl || !host) return;
    setOpenCapsule(null);
    if (cap.key === BROWSER_CAPSULE_KEY) {
      if (mode === 'left' || mode === 'center' || mode === 'right') {
        const vp = getStageViewport(host);
        const pad = MAXIMIZE_SIDE_INSET;
        const top = MAXIMIZE_TOP_OFFSET;
        const h = Math.max(360, vp.height - top - DOCK_CLEARANCE);
        const halfW = Math.floor((vp.width - pad * 3) / 2);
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
  const showAgentStrip = isAgentControl || agentStageHandoff !== 'idle';

  const agentStripLayout = (() => {
    const allWins = agentStage?.windows ?? [];
    if (!showAgentStrip || allWins.length === 0) return null;
    const primaryWins = allWins.filter((w) => !w.floating);
    const wins = primaryWins.length > 0 ? primaryWins : allWins;
    const floatingWins = primaryWins.length > 0 ? allWins.filter((w) => w.floating) : [];
    const activeFloating =
      floatingWins.find((w) => w.key === agentStage?.focusedKey || w.focused) ??
      (actionHighlight?.windowKey
        ? floatingWins.find((w) => w.key === actionHighlight.windowKey)
        : undefined) ??
      null;
    const sw = Math.max(480, stageViewport.width);
    const sh = Math.max(360, stageViewport.height);
    const top = 82;
    const hasRail = wins.length > 1;
    const bottom = hasNarration ? (hasRail ? 114 : 88) : hasRail ? 68 : 36;
    const gap = 24;
    const titlebarH = 34;
    const maxCardHeight = Math.max(240, sh - top - bottom);
    const maxCardWidth =
      wins.length === 1
        ? Math.round(Math.min(sw - 128, sw * 0.84))
        : Math.round(Math.min(sw * 0.66, 900));
    const computeCardSize = (win: AgentStageWindow, capW: number, capH: number) => {
      const measured = windowPreviewAspects[win.key];
      const fallback = win.width > 0 && win.height > 0 ? win.width / win.height : 1280 / 800;
      const aspect =
        typeof measured === 'number' && Number.isFinite(measured) && measured > 0.2 && measured < 6
          ? measured
          : fallback;
      const maxBH = Math.max(140, capH - titlebarH);
      let bodyW = capW;
      let bodyH = Math.round(bodyW / aspect);
      if (bodyH > maxBH) {
        bodyH = maxBH;
        bodyW = Math.round(bodyH * aspect);
      }
      const width = Math.max(280, Math.min(capW, bodyW));
      const height = Math.max(180 + titlebarH, Math.min(capH, bodyH + titlebarH));
      return { width, height };
    };
    const cardSizes = wins.map((win) => computeCardSize(win, maxCardWidth, maxCardHeight));
    const preferredPrimaryKey =
      activeFloating?.parentKey ??
      (agentStage?.focusedKey && wins.some((w) => w.key === agentStage.focusedKey)
        ? agentStage.focusedKey
        : null);
    const byFocusedKey = preferredPrimaryKey
      ? wins.findIndex((w) => w.key === preferredPrimaryKey)
      : -1;
    const focusedIdx =
      byFocusedKey >= 0 ? byFocusedKey : Math.max(0, wins.findIndex((w) => w.focused));
    let offsetBeforeFocused = 0;
    for (let i = 0; i < focusedIdx; i += 1) {
      offsetBeforeFocused += cardSizes[i].width + gap;
    }
    const focusedWidth = cardSizes[focusedIdx]?.width ?? maxCardWidth;
    const trackOffsetX = Math.round(sw / 2 - (offsetBeforeFocused + focusedWidth / 2));
    const activeFloatingSize = activeFloating
      ? computeCardSize(
          activeFloating,
          Math.round(Math.min(maxCardWidth * 0.78, Math.max(360, activeFloating.width || 640))),
          Math.round(Math.min(maxCardHeight * 0.84, Math.max(260, (activeFloating.height || 480) + titlebarH))),
        )
      : null;
    return {
      wins,
      top,
      maxCardHeight,
      cardSizes,
      gap,
      focusedIdx,
      trackOffsetX,
      activeFloating,
      activeFloatingSize,
    };
  })();

  return (
    <div className="hi0-live-stage" ref={stageRef}>
      {!isAgentControl ? (
        <div
          className="hi0-wland-canvas-host"
          data-handoff-holding={agentStageHandoff === 'holding' ? 'true' : 'false'}
          ref={containerRef}
          aria-label={t('stage.canvasAria')}
        />
      ) : null}

      {showAgentStrip && agentStripLayout ? (
          <div
            className="hi0-agent-strip"
            data-working={isAgentControl && isAgentWorking}
            data-handoff={agentStageHandoff}
            aria-label={t('stage.agentStrip.aria')}
          >
            <div
              className="hi0-agent-strip__track"
              style={{
                top: `${agentStripLayout.top}px`,
                height: `${agentStripLayout.maxCardHeight}px`,
                gap: `${agentStripLayout.gap}px`,
                transform: `translate3d(${agentStripLayout.trackOffsetX}px, 0, 0)`,
              }}
            >
              {agentStripLayout.wins.map((win, idx) => {
                const isFocused = idx === agentStripLayout.focusedIdx;
                const cardSize = agentStripLayout.cardSizes[idx];
                const imgSrc = windowPreviews[win.key];
                const highlightMatchesWin = actionHighlight?.windowKey
                  ? actionHighlight.windowKey === win.key
                  : isFocused && !agentStripLayout.activeFloating;
                const showPointerOverlay =
                  isAgentControl && highlightMatchesWin && Boolean(actionHighlight) && win.width > 0 && win.height > 0;

                const stripBadge = resolveWindowAppBadge(win.appId, apps, win.title, locale);
                const stripFirstPartySvg = renderFirstPartyTitlebarIconSvg(
                  stripBadge.id,
                  18,
                  stripBadge.url,
                );
                const statusLabel = isAgentWorking
                  ? activeAgentLabel
                    ? t('stage.agentStrip.workingNamed', { name: activeAgentLabel })
                    : t('stage.agentStrip.working')
                  : activeAgentLabel
                    ? t('stage.agentStrip.managingNamed', { name: activeAgentLabel })
                    : t('stage.agentStrip.managing');

                return (
                  <div
                    key={win.key}
                    className="hi0-agent-strip__card"
                    data-focused={isFocused}
                    data-working={isAgentControl && isFocused && isAgentWorking}
                    style={{
                      width: `${cardSize.width}px`,
                      height: `${cardSize.height}px`,
                    }}
                  >
                    <div className="hi0-agent-strip__bar">
                      <span className="hi0-win-brand">
                        {stripFirstPartySvg ? (
                          <span
                            className="hi0-win-app-svg"
                            aria-hidden="true"
                            dangerouslySetInnerHTML={{ __html: stripFirstPartySvg }}
                          />
                        ) : stripBadge.iconUrl ? (
                          <img
                            className="hi0-win-app-icon hi0-win-app-icon--visible"
                            src={stripBadge.iconUrl}
                            alt=""
                            draggable={false}
                            onError={(ev) => {
                              ev.currentTarget.style.display = 'none';
                            }}
                          />
                        ) : null}
                        <span className="hi0-agent-strip__title">{stripBadge.label}</span>
                      </span>
                      <span
                        className="hi0-agent-strip__pill"
                        data-focused={isFocused}
                        data-working={isAgentControl && isFocused && isAgentWorking}
                        aria-hidden="true"
                      />
                      {isAgentControl && isFocused ? (
                        <span className="hi0-agent-strip__status" data-working={isAgentWorking}>
                          <span
                            className="hi0-agent-strip__status-dot"
                            style={activeAgentColor ? { backgroundColor: activeAgentColor } : undefined}
                            aria-hidden="true"
                          />
                          <span>{statusLabel}</span>
                        </span>
                      ) : null}
                    </div>
                    <div className="hi0-agent-strip__body">
                      {imgSrc ? (
                        <img
                          className="hi0-agent-strip__img"
                          src={imgSrc}
                          alt={win.title}
                          draggable={false}
                          onLoad={(ev) => {
                            const { naturalWidth, naturalHeight } = ev.currentTarget;
                            if (naturalWidth > 0 && naturalHeight > 0) {
                              const nextAspect = naturalWidth / naturalHeight;
                              setWindowPreviewAspects((prev) => {
                                const cur = prev[win.key];
                                if (cur !== undefined && Math.abs(cur - nextAspect) < 0.005) {
                                  return prev;
                                }
                                return { ...prev, [win.key]: nextAspect };
                              });
                            }
                          }}
                        />
                      ) : (
                        <div className="hi0-agent-strip__loading">
                          <span>{win.title}</span>
                        </div>
                      )}
                      {showPointerOverlay && actionHighlight ? (
                        <AgentPointerOverlay highlight={actionHighlight} win={win} />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>

            {agentStripLayout.activeFloating && agentStripLayout.activeFloatingSize ? (() => {
              const fWin = agentStripLayout.activeFloating;
              const fSize = agentStripLayout.activeFloatingSize;
              const fImg = windowPreviews[fWin.key];
              const fBadge = resolveWindowAppBadge(fWin.appId, apps, fWin.title, locale);
              const fSvg = renderFirstPartyTitlebarIconSvg(fBadge.id, 18, fBadge.url);
              const showFloatingPointer =
                isAgentControl &&
                Boolean(actionHighlight) &&
                (!actionHighlight?.windowKey || actionHighlight.windowKey === fWin.key) &&
                fWin.width > 0 &&
                fWin.height > 0;
              return (
                <div
                  className="hi0-agent-strip__modal-wrap"
                  style={{
                    top: `${agentStripLayout.top}px`,
                    height: `${agentStripLayout.maxCardHeight}px`,
                  }}
                >
                  <div
                    className="hi0-agent-strip__card hi0-agent-strip__modal"
                    data-focused="true"
                    data-working={isAgentControl && isAgentWorking}
                    style={{
                      width: `${fSize.width}px`,
                      height: `${fSize.height}px`,
                    }}
                  >
                    <div className="hi0-agent-strip__bar">
                      <span className="hi0-win-brand">
                        {fSvg ? (
                          <span
                            className="hi0-win-app-svg"
                            aria-hidden="true"
                            dangerouslySetInnerHTML={{ __html: fSvg }}
                          />
                        ) : fBadge.iconUrl ? (
                          <img
                            className="hi0-win-app-icon hi0-win-app-icon--visible"
                            src={fBadge.iconUrl}
                            alt=""
                            draggable={false}
                            onError={(ev) => {
                              ev.currentTarget.style.display = 'none';
                            }}
                          />
                        ) : null}
                        <span className="hi0-agent-strip__title">{fBadge.label}</span>
                      </span>
                      <span
                        className="hi0-agent-strip__pill"
                        data-focused="true"
                        data-working={isAgentControl && isAgentWorking}
                        aria-hidden="true"
                      />
                    </div>
                    <div className="hi0-agent-strip__body">
                      {fImg ? (
                        <img
                          className="hi0-agent-strip__img"
                          src={fImg}
                          alt={fWin.title}
                          draggable={false}
                        />
                      ) : (
                        <div className="hi0-agent-strip__loading">
                          <span>{fWin.title}</span>
                        </div>
                      )}
                      {showFloatingPointer && actionHighlight ? (
                        <AgentPointerOverlay highlight={actionHighlight} win={fWin} />
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })() : null}

            {/* Grounded Live Agent Status & Reasoning Strip directly beneath the centered window */}
            {isAgentControl ? (
            <div className="hi0-agent-bottom">
              {agentStripLayout.wins.length > 1 ? (
                <div
                  className="hi0-agent-rail"
                  role="tablist"
                  aria-label={t('stage.agentStrip.switchWindowAria')}
                >
                  {agentStripLayout.wins.map((win, idx) => {
                    const isFocused = idx === agentStripLayout.focusedIdx;
                    const badge = resolveWindowAppBadge(win.appId, apps, win.title, locale);
                    return (
                      <span
                        key={win.key}
                        role="presentation"
                        aria-label={badge.label}
                        className="hi0-agent-rail__pager"
                        data-active={isFocused}
                      />
                    );
                  })}
                </div>
              ) : null}

              {hasNarration ? (
                <div
                  className="hi0-agent-narration"
                  data-working={isAgentWorking}
                >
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
              ) : null}
            </div>
            ) : null}
          </div>
      ) : null}

      {hasBrowserWindow && !browserMinimized && containerRef.current
        ? createPortal(
            <Hi0BrowserWindow
              tabs={mergedBrowserTabs}
              activeTabId={browserActiveTabId}
              rect={browserRect}
              maximized={browserMaximized}
              pinned={browserPinned}
              focused={browserFocused}
              zIndex={browserZIndex}
              viewportRef={browserViewportRef}
              onFocus={() => {
                focusActiveBrowserSurface();
                fitActiveBrowserTab(true);
              }}
              onRectChange={setBrowserRect}
              onToggleMaximize={() => setBrowserMaximized((v) => !v)}
              onMinimize={() => buildBrowserBridge().onMinimizeBrowser()}
              onCloseAll={() => buildBrowserBridge().onCloseBrowser()}
              onOpenCapsule={(anchor) => toggleCapsuleStable(BROWSER_CAPSULE_KEY, anchor)}
              onSelectTab={handleBrowserSelectTab}
              onNewTab={handleBrowserNewTab}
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
        })() : !hasEverBeenReady ? (
          <div className="hi0-stage-pill" role="status">
            <span className="hi0-pill-dot" />
            <span>{t('stage.status.waking')}</span>
          </div>
      ) : !isAgentControl && linkStatus === 'error' ? (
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
      ) : !isAgentControl && linkStatus === 'reconnecting' ? (
        <div className="hi0-stage-pill" role="status">
          <span className="hi0-pill-dot" />
          <span>{t('stage.status.reconnecting')}</span>
        </div>
      ) : null}
    </div>
  );
}
