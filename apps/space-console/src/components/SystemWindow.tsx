import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Maximize2,
  Minimize2,
  Minus,
  MoreVertical,
  MoveHorizontal,
  MoveVertical,
  PanelLeft,
  PanelRight,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  ESCAPE_LAYER_PRIORITY,
  ESCAPE_PASS_THROUGH,
  useEscapeLayer,
  type EscapeDismissResult,
} from '../lib/escape-stack';
import { startPointerSession } from '../lib/pointer-session';
import {
  WINDOW_NUDGE_STEP,
  WINDOW_RESIZE_STEP,
  WINDOW_SIZE_PRESETS,
  type WindowSizePreset,
} from '../lib/window-actions';
import { ChromeButton, DropdownMenu, ToggleButton, useLiveAnnouncer } from '../ui';
import { createRafCoalescer } from '../window-layout';
import { computeMultiEdgeResizeRect, type ResizeEdge } from '../window-layout';
import './system-window.css';

const SystemWindowWidthContext = createContext<number | null>(null);

/**
 * Live floating width (in pixels) of the enclosing `SystemWindow`, or `null`
 * when rendered outside a `SystemWindow`.
 */
export function useSystemWindowWidth(): number | null {
  return useContext(SystemWindowWidthContext);
}

const COMPACT_HEADER_BREAKPOINT = 560;

export interface SystemWindowHeaderAction {
  id: string;
  label: string;
  icon?: ReactNode;
  title?: string;
  disabled?: boolean;
  className?: string;
  onSelect: () => void;
}

export interface SystemWindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SystemWindowWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SystemWindowProps {
  /** Stable identifier used to preserve window geometry across toggles/re-renders. */
  windowId: string;
  open: boolean;
  title: string;
  /** Optional `aria-labelledby` target id when custom content supplies the heading. */
  ariaLabelledBy?: string;
  icon?: ReactNode;
  /** Optional leading control inside the titlebar (e.g. Settings back breadcrumb). */
  headerLeading?: ReactNode;
  /** Optional app-specific toolbar actions placed to the left of window controls. */
  headerActions?: ReactNode;
  /** Optional secondary toolbar actions that collapse into a compact overflow menu below 560px. */
  headerSecondaryActions?: readonly SystemWindowHeaderAction[];
  /** Optional center content inside the titlebar. */
  headerCenter?: ReactNode;
  /** Optional extra CSS class on the outer window frame. */
  className?: string;
  /** Optional extra CSS class on the scrollable/flex content body container. */
  bodyClassName?: string;
  /** Default floating width in pixels (clamped to safe desktop work area). */
  defaultWidth?: number;
  /** Default floating height in pixels (clamped to safe desktop work area). */
  defaultHeight?: number;
  minWidth?: number;
  minHeight?: number;
  /** Stagger index to cascade multiple system windows cleanly without stacking dead-center. */
  cascadeIndex?: number;
  /** Desktop stacking z-index allocated via App.tsx's shared window z-index counter. */
  zIndex?: number;
  focused?: boolean;
  /** Shift safe work area cleanly when the side Companion Drawer is open. */
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  /** Allow maximizing to fill safe desktop work area (default true). */
  maximizable?: boolean;
  /** Optional minimize callback; hides minimize button when omitted. */
  onMinimize?: () => void;
  onFocus?: () => void;
  onClose: () => void;
  /** Optional custom aria-label for the close button. */
  closeAriaLabel?: string;
  /** Optional element to return keyboard focus to when this window closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Optional data attributes forwarded to the outer window element. */
  dataAttributes?: Record<string, string | undefined>;
  children: ReactNode;
}

const RESIZE_EDGES: readonly ResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

const INTERACTIVE_DRAG_EXCLUDE =
  'button, a, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="combobox"], [contenteditable="true"], [data-no-drag="true"]';

const SAFE_TOP_INSET = 68;
const SAFE_BOTTOM_INSET = 92;
const SAFE_LEFT_RAIL_INSET = 76;
const SAFE_EDGE_GUTTER = 20;
const COMPANION_DRAWER_CLEARANCE = 432;

const persistedRects = new Map<string, SystemWindowRect>();
const openSystemWindows = new Map<string, number>();

interface SystemWindowContextValue {
  windowId: string;
  focused: boolean;
}

const SystemWindowContext = createContext<SystemWindowContextValue | null>(null);

interface SystemWindowKeydownOwnershipOptions {
  focused?: boolean;
  activeElement?: EventTarget | null;
}

interface SystemWindowEscapeLayerOptions {
  windowId?: string;
}

interface SystemWindowKeydownOptions {
  windowId?: string;
  focused?: boolean;
  capture?: boolean;
}

export function setSystemWindowZOrderForTest(windowId: string, zIndex: number | null): void {
  if (zIndex === null) {
    openSystemWindows.delete(windowId);
  } else {
    openSystemWindows.set(windowId, zIndex);
  }
}

export function clearSystemWindowZOrderForTest(): void {
  openSystemWindows.clear();
}

function isTopmostSystemWindow(windowId: string): boolean {
  if (openSystemWindows.size <= 1) return true;
  const mine = openSystemWindows.get(windowId);
  if (mine === undefined) return true;
  for (const [id, z] of openSystemWindows.entries()) {
    if (id !== windowId && z > mine) return false;
  }
  return true;
}

/**
 * Whether a system window should consume an Escape keypress.
 * - Focus inside a system window: only that window handles Escape, and only when it
 *   is also the topmost open system window (preventing hidden background dismissal).
 * - Focus inside a guest app / browser window / other desktop surface: no system
 *   window handles it, so Escape reaches vim, terminals, web pages, etc.
 * - No meaningful focus (body): the topmost open system window handles it.
 */
export function canSystemWindowHandleEscape(windowId: string): boolean {
  if (typeof document === 'undefined') return isTopmostSystemWindow(windowId);
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) {
    return isTopmostSystemWindow(windowId);
  }
  const owner = active.closest('[data-system-window]');
  if (owner) {
    return (
      owner.getAttribute('data-system-window') === windowId &&
      isTopmostSystemWindow(windowId)
    );
  }
  return false;
}

/**
 * Whether a system window currently owns keyboard focus for window-scoped shortcuts.
 * - Must be the topmost open system window in `openSystemWindows`.
 * - If `document.activeElement` is inside a `[data-system-window]`, only that window owns it.
 * - If `document.activeElement` is `null`, `document.body`, or `document.documentElement`,
 *   the window owns keyboard focus only when it holds desktop focus (`focused !== false`).
 * - Focus inside a guest app, terminal, browser window, or other desktop surface returns `false`.
 */
export function canSystemWindowHandleKeydown(
  windowId: string,
  options?: SystemWindowKeydownOwnershipOptions,
): boolean {
  if (!isTopmostSystemWindow(windowId)) return false;
  const focused = options?.focused ?? true;
  const hasExplicitActive = Boolean(options && 'activeElement' in options);
  const active = hasExplicitActive
    ? options?.activeElement ?? null
    : typeof document !== 'undefined'
      ? document.activeElement
      : null;

  if (!hasExplicitActive && typeof document === 'undefined') {
    return focused;
  }

  if (
    !active ||
    (typeof document !== 'undefined' &&
      (active === document.body || active === document.documentElement))
  ) {
    return focused;
  }

  const activeEl = active as { closest?: (selector: string) => Element | null };
  const owner =
    typeof activeEl.closest === 'function' ? activeEl.closest('[data-system-window]') : null;
  if (owner) {
    return owner.getAttribute('data-system-window') === windowId;
  }
  return false;
}

/**
 * Wraps `useEscapeLayer` with automatic `SystemWindow` focus and topmost gating.
 * - Inside a `SystemWindow` (or with an explicit `options.windowId`), returns
 *   `ESCAPE_PASS_THROUGH` whenever `canSystemWindowHandleEscape` is false.
 * - Outside a `SystemWindow`, runs `onDismiss` directly.
 */
export function useSystemWindowEscapeLayer(
  active: boolean,
  priority: number,
  onDismiss: (ev: KeyboardEvent) => EscapeDismissResult,
  options?: SystemWindowEscapeLayerOptions,
): void {
  const ctx = useContext(SystemWindowContext);
  const effectiveWindowId = options?.windowId ?? ctx?.windowId ?? null;

  useEscapeLayer(active, priority, (ev) => {
    if (effectiveWindowId && !canSystemWindowHandleEscape(effectiveWindowId)) {
      return ESCAPE_PASS_THROUGH;
    }
    return onDismiss(ev);
  });
}

/**
 * Attaches a `window` `keydown` listener scoped to the enclosing (or explicitly
 * identified) `SystemWindow`, ignoring events when the window does not own keyboard focus.
 */
export function useSystemWindowKeydown(
  active: boolean,
  onKeyDown: (ev: KeyboardEvent) => void,
  options?: SystemWindowKeydownOptions,
): void {
  const ctx = useContext(SystemWindowContext);
  const effectiveWindowId = options?.windowId ?? ctx?.windowId ?? null;
  const effectiveFocused = options?.focused ?? ctx?.focused ?? true;
  const capture = Boolean(options?.capture);

  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  const windowIdRef = useRef(effectiveWindowId);
  windowIdRef.current = effectiveWindowId;
  const focusedRef = useRef(effectiveFocused);
  focusedRef.current = effectiveFocused;

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const listener = (ev: KeyboardEvent) => {
      const wid = windowIdRef.current;
      if (wid && !canSystemWindowHandleKeydown(wid, { focused: focusedRef.current })) {
        return;
      }
      onKeyDownRef.current(ev);
    };
    window.addEventListener('keydown', listener, capture);
    return () => window.removeEventListener('keydown', listener, capture);
  }, [active, capture]);
}

export function computeSystemWindowWorkArea(opts?: {
  viewportWidth?: number;
  viewportHeight?: number;
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  windowsShell?: boolean;
}): SystemWindowWorkArea {
  const vw =
    opts?.viewportWidth ??
    (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1440);
  const vh =
    opts?.viewportHeight ??
    (typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 900);

  const companionOpen = Boolean(opts?.companionOpen);
  const companionSide = opts?.companionSide ?? 'right';
  const isWindowsShell =
    opts?.windowsShell ??
    (typeof document !== 'undefined' &&
      document.documentElement.dataset.hi0Shell === 'windows' &&
      document.documentElement.dataset.hi0Fullscreen !== 'true');

  const compactViewport = vw < 960;
  const baseLeft = compactViewport ? 16 : SAFE_LEFT_RAIL_INSET;
  const baseRight = compactViewport ? 16 : SAFE_EDGE_GUTTER;

  let left = baseLeft;
  let right = baseRight;
  if (companionOpen) {
    const companionPad = compactViewport
      ? Math.min(COMPANION_DRAWER_CLEARANCE, Math.max(80, vw - 440))
      : COMPANION_DRAWER_CLEARANCE;
    if (companionSide === 'left') {
      left = Math.max(baseLeft, companionPad);
    } else {
      right = Math.max(baseRight, companionPad);
    }
  }

  const winCaptionInset = isWindowsShell ? 36 : 0;
  const top = (vh < 680 ? 54 : SAFE_TOP_INSET) + winCaptionInset;
  const bottom = vh < 680 ? 74 : SAFE_BOTTOM_INSET;

  const width = Math.max(320, vw - left - right);
  const height = Math.max(260, vh - top - bottom);
  return { x: left, y: top, width, height };
}

export function computeInitialSystemWindowRect(opts: {
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
  cascadeIndex: number;
  workArea: SystemWindowWorkArea;
}): SystemWindowRect {
  const { workArea } = opts;
  const cascadeX = (opts.cascadeIndex % 4) * 26;
  const cascadeY = (opts.cascadeIndex % 4) * 20;
  const effectiveMinW = Math.min(opts.minWidth, workArea.width);
  const effectiveMinH = Math.min(opts.minHeight, workArea.height);
  const width = Math.max(effectiveMinW, Math.min(opts.defaultWidth, workArea.width));
  const availHeight = Math.max(effectiveMinH, workArea.height - cascadeY);
  const height = Math.max(effectiveMinH, Math.min(opts.defaultHeight, availHeight));

  const centeredX = workArea.x + Math.round((workArea.width - width) / 2) + cascadeX;
  const centeredY = workArea.y + Math.round((workArea.height - height) / 2) + cascadeY;
  const maxInitX = workArea.x + Math.max(0, workArea.width - width);
  const maxInitY = workArea.y + Math.max(0, workArea.height - height);
  const x = Math.round(Math.max(workArea.x, Math.min(centeredX, maxInitX)));
  const y = Math.round(Math.max(workArea.y, Math.min(centeredY, maxInitY)));
  return { x, y, width: Math.round(width), height: Math.round(height) };
}

export function clampSystemWindowRect(
  rect: SystemWindowRect,
  workArea: SystemWindowWorkArea,
  minWidth: number,
  minHeight: number,
): SystemWindowRect {
  // Windows always stay fully inside the safe desktop work area: never under the
  // Dynamic Island, Shell Rail, Spirit Orb, Companion Drawer, or off-screen.
  const effectiveMinW = Math.min(minWidth, workArea.width);
  const effectiveMinH = Math.min(minHeight, workArea.height);
  const width = Math.round(Math.max(effectiveMinW, Math.min(rect.width, workArea.width)));
  const height = Math.round(Math.max(effectiveMinH, Math.min(rect.height, workArea.height)));

  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  const x = Math.round(Math.max(workArea.x, Math.min(rect.x, maxX)));
  const y = Math.round(Math.max(workArea.y, Math.min(rect.y, maxY)));
  return { x, y, width, height };
}

export function computeSnappedSystemWindowRect(
  side: 'left' | 'right' | 'center',
  workArea: SystemWindowWorkArea,
  minWidth: number,
  minHeight: number,
  currentRect?: SystemWindowRect,
): SystemWindowRect {
  const effectiveMinW = Math.min(minWidth, workArea.width);
  const effectiveMinH = Math.min(minHeight, workArea.height);
  if (side === 'left' || side === 'right') {
    const gap = Math.min(12, Math.max(0, workArea.width - 2));
    const halfWidth = Math.floor((workArea.width - gap) / 2);
    const width = Math.max(effectiveMinW, Math.min(halfWidth, workArea.width));
    const x = side === 'left' ? workArea.x : workArea.x + workArea.width - width;
    return clampSystemWindowRect(
      { x, y: workArea.y, width, height: workArea.height },
      workArea,
      minWidth,
      minHeight,
    );
  }

  const targetW = currentRect
    ? currentRect.width
    : Math.max(effectiveMinW, Math.round(workArea.width * 0.72));
  const targetH = currentRect
    ? currentRect.height
    : Math.max(effectiveMinH, Math.round(workArea.height * 0.86));
  const width = Math.max(effectiveMinW, Math.min(targetW, workArea.width));
  const height = Math.max(effectiveMinH, Math.min(targetH, workArea.height));
  const x = workArea.x + Math.round((workArea.width - width) / 2);
  const y = workArea.y + Math.round((workArea.height - height) / 2);
  return clampSystemWindowRect({ x, y, width, height }, workArea, minWidth, minHeight);
}

export function computeNudgedSystemWindowRect(
  rect: SystemWindowRect,
  dx: number,
  dy: number,
  workArea: SystemWindowWorkArea,
  minWidth: number,
  minHeight: number,
): SystemWindowRect {
  return clampSystemWindowRect(
    {
      ...rect,
      x: rect.x + dx,
      y: rect.y + dy,
    },
    workArea,
    minWidth,
    minHeight,
  );
}

export function computeResizedSystemWindowRect(
  rect: SystemWindowRect,
  dw: number,
  dh: number,
  workArea: SystemWindowWorkArea,
  minWidth: number,
  minHeight: number,
): SystemWindowRect {
  return clampSystemWindowRect(
    {
      ...rect,
      width: rect.width + dw,
      height: rect.height + dh,
    },
    workArea,
    minWidth,
    minHeight,
  );
}

export function computePresetSystemWindowRect(
  rect: SystemWindowRect,
  preset: WindowSizePreset,
  workArea: SystemWindowWorkArea,
  minWidth: number,
  minHeight: number,
): SystemWindowRect {
  const target = WINDOW_SIZE_PRESETS[preset];
  return clampSystemWindowRect(
    {
      x: rect.x,
      y: rect.y,
      width: target.width,
      height: target.height,
    },
    workArea,
    minWidth,
    minHeight,
  );
}

export function SystemWindow({
  windowId,
  open,
  title,
  ariaLabelledBy,
  icon,
  headerLeading,
  headerActions,
  headerSecondaryActions,
  headerCenter,
  className,
  bodyClassName,
  defaultWidth = 960,
  defaultHeight = 660,
  minWidth = 520,
  minHeight = 380,
  cascadeIndex = 0,
  zIndex = 200,
  focused = true,
  companionOpen = false,
  companionSide = 'right',
  maximizable = true,
  onMinimize,
  onFocus,
  onClose,
  closeAriaLabel,
  returnFocusRef,
  dataAttributes,
  children,
}: SystemWindowProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [maximized, setMaximized] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [rect, setRect] = useState<SystemWindowRect>(() => {
    const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
    const saved = persistedRects.get(windowId);
    if (saved) {
      return clampSystemWindowRect(saved, workArea, minWidth, minHeight);
    }
    return computeInitialSystemWindowRect({
      defaultWidth,
      defaultHeight,
      minWidth,
      minHeight,
      cascadeIndex,
      workArea,
    });
  });

  const rectRef = useRef(rect);
  rectRef.current = rect;

  const maximizedRef = useRef(maximized);
  maximizedRef.current = maximized;

  const winRef = useRef<HTMLElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const skipTriggerFocusRestoreRef = useRef(false);
  const prevOpenRef = useRef(false);
  const prevFocusedRef = useRef(focused);
  const pointerFocusRef = useRef(false);
  const pointerFocusRafRef = useRef<number | null>(null);
  const prevCompanionOpenRef = useRef(companionOpen);
  const preCompanionRectRef = useRef<SystemWindowRect | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const activePointerCleanupRef = useRef<(() => void) | null>(null);
  const systemWindowContext = useMemo<SystemWindowContextValue>(
    () => ({ windowId, focused }),
    [windowId, focused],
  );

  useEffect(() => {
    if (!open) {
      activePointerCleanupRef.current?.();
      activePointerCleanupRef.current = null;
      return undefined;
    }
    return () => {
      activePointerCleanupRef.current?.();
      activePointerCleanupRef.current = null;
    };
  }, [open]);

  // Cancel any pending pointer-focus guard frame on unmount.
  useEffect(() => {
    return () => {
      if (
        pointerFocusRafRef.current !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(pointerFocusRafRef.current);
        pointerFocusRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setMenuOpen(false);
      skipTriggerFocusRestoreRef.current = false;
    }
  }, [open]);

  // Track live open SystemWindow z-order so Escape always dismisses the topmost window first.
  useEffect(() => {
    if (!open) {
      openSystemWindows.delete(windowId);
      return;
    }
    openSystemWindows.set(windowId, zIndex);
    return () => {
      openSystemWindows.delete(windowId);
    };
  }, [open, windowId, zIndex]);

  // Move focus gently into the window frame on open and restore it on close.
  useEffect(() => {
    if (open) {
      const active =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (active && active !== document.body && active !== document.documentElement) {
        previousActiveRef.current = active;
      }
      const frame = winRef.current;
      if (frame && !frame.contains(document.activeElement)) {
        frame.focus({ preventScroll: true });
      }
      return () => {
        const target = returnFocusRef?.current?.isConnected
          ? returnFocusRef.current
          : previousActiveRef.current?.isConnected
            ? previousActiveRef.current
            : null;
        previousActiveRef.current = null;
        if (target) {
          window.requestAnimationFrame(() => {
            if (target.isConnected) target.focus({ preventScroll: true });
          });
        }
      };
    }
    return undefined;
  }, [open, returnFocusRef]);

  // Transfer focus into the window frame when an already-open window is reactivated
  // from outside (e.g. shell rail, dock, or shortcut), without clobbering pointer clicks
  // on focusable children inside the window.
  useEffect(() => {
    const wasFocused = prevFocusedRef.current;
    prevFocusedRef.current = open ? focused : false;
    if (!open || !focused || wasFocused || pointerFocusRef.current) {
      return;
    }
    const frame = winRef.current;
    if (!frame || typeof document === 'undefined' || frame.contains(document.activeElement)) {
      return;
    }
    const active =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active !== document.body && active !== document.documentElement) {
      previousActiveRef.current = active;
    }
    frame.focus({ preventScroll: true });
  }, [open, focused]);

  // Re-clamp cleanly whenever the window opens or viewport / companion drawer changes.
  // When Companion Drawer opens, snapshot the pre-companion geometry so closing it restores cleanly.
  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      prevCompanionOpenRef.current = companionOpen;
      preCompanionRectRef.current = null;
      return;
    }

    const companionJustOpened = companionOpen && !prevCompanionOpenRef.current;
    const companionJustClosed = !companionOpen && prevCompanionOpenRef.current;
    prevCompanionOpenRef.current = companionOpen;

    if (companionJustOpened && prevOpenRef.current && !preCompanionRectRef.current) {
      preCompanionRectRef.current = { ...rectRef.current };
    }

    const syncToViewport = () => {
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      setRect((prev) => {
        let base = prev;
        if (!prevOpenRef.current && !persistedRects.has(windowId)) {
          base = computeInitialSystemWindowRect({
            defaultWidth,
            defaultHeight,
            minWidth,
            minHeight,
            cascadeIndex,
            workArea,
          });
        } else if (companionJustClosed && preCompanionRectRef.current) {
          base = preCompanionRectRef.current;
          preCompanionRectRef.current = null;
        }
        const clamped = clampSystemWindowRect(base, workArea, minWidth, minHeight);
        // On fresh open, also ensure the right edge doesn't overlap an open companion drawer.
        if (!prevOpenRef.current && companionOpen) {
          const maxRight = workArea.x + workArea.width;
          if (clamped.x + clamped.width > maxRight) {
            clamped.x = Math.max(workArea.x, maxRight - clamped.width);
          }
          if (clamped.x < workArea.x) {
            clamped.x = workArea.x;
          }
        }
        if (
          clamped.x === prev.x &&
          clamped.y === prev.y &&
          clamped.width === prev.width &&
          clamped.height === prev.height
        ) {
          return prev;
        }
        return clamped;
      });
      prevOpenRef.current = true;
    };

    syncToViewport();
    const resizeCoalescer = createRafCoalescer<void>(() => {
      syncToViewport();
    });
    const onWindowResize = () => {
      resizeCoalescer.schedule(undefined);
    };
    window.addEventListener('resize', onWindowResize);
    return () => {
      resizeCoalescer.cancel();
      window.removeEventListener('resize', onWindowResize);
    };
  }, [
    open,
    windowId,
    defaultWidth,
    defaultHeight,
    minWidth,
    minHeight,
    cascadeIndex,
    companionOpen,
    companionSide,
  ]);

  const handleToggleMaximize = useCallback(() => {
    if (!maximizable) return;
    onFocus?.();
    const nextMaximized = !maximizedRef.current;
    maximizedRef.current = nextMaximized;
    setMaximized(nextMaximized);
    announce(
      `${title}: ${nextMaximized ? t('stage.window.maximize') : t('stage.window.restore')}`,
      {
        politeness: 'polite',
        dedupeKey: `syswin:${windowId}:maximize`,
      },
    );
  }, [announce, maximizable, onFocus, t, title, windowId]);

  const handleSnap = useCallback(
    (side: 'left' | 'right' | 'center') => {
      onFocus?.();
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      const next = computeSnappedSystemWindowRect(side, workArea, minWidth, minHeight, rectRef.current);
      maximizedRef.current = false;
      setMaximized(false);
      rectRef.current = next;
      setRect(next);
      persistedRects.set(windowId, next);
      const actionLabel =
        side === 'left'
          ? t('stage.window.snapLeft')
          : side === 'right'
            ? t('stage.window.snapRight')
            : t('stage.window.center');
      announce(`${title}: ${actionLabel}`, {
        politeness: 'polite',
        dedupeKey: `syswin:${windowId}:geometry`,
      });
    },
    [announce, companionOpen, companionSide, minHeight, minWidth, onFocus, t, title, windowId],
  );

  const handleNudge = useCallback(
    (dx: number, dy: number, label: string) => {
      if (maximizedRef.current) return;
      onFocus?.();
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      const next = computeNudgedSystemWindowRect(
        rectRef.current,
        dx,
        dy,
        workArea,
        minWidth,
        minHeight,
      );
      rectRef.current = next;
      setRect(next);
      persistedRects.set(windowId, next);
      announce(`${title}: ${label}`, {
        politeness: 'polite',
        dedupeKey: `syswin:${windowId}:geometry`,
      });
    },
    [announce, companionOpen, companionSide, minHeight, minWidth, onFocus, title, windowId],
  );

  const handleResizeStep = useCallback(
    (dw: number, dh: number, label: string) => {
      if (maximizedRef.current) return;
      onFocus?.();
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      const next = computeResizedSystemWindowRect(
        rectRef.current,
        dw,
        dh,
        workArea,
        minWidth,
        minHeight,
      );
      rectRef.current = next;
      setRect(next);
      persistedRects.set(windowId, next);
      announce(`${title}: ${label} (${next.width}×${next.height})`, {
        politeness: 'polite',
        dedupeKey: `syswin:${windowId}:geometry`,
      });
    },
    [announce, companionOpen, companionSide, minHeight, minWidth, onFocus, title, windowId],
  );

  const handleResizePreset = useCallback(
    (preset: WindowSizePreset, label: string) => {
      if (maximizedRef.current) return;
      onFocus?.();
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      const next = computePresetSystemWindowRect(
        rectRef.current,
        preset,
        workArea,
        minWidth,
        minHeight,
      );
      rectRef.current = next;
      setRect(next);
      persistedRects.set(windowId, next);
      announce(`${title}: ${label} (${next.width}×${next.height})`, {
        politeness: 'polite',
        dedupeKey: `syswin:${windowId}:geometry`,
      });
    },
    [announce, companionOpen, companionSide, minHeight, minWidth, onFocus, title, windowId],
  );

  const handleTitlebarPointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLElement>) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest(INTERACTIVE_DRAG_EXCLUDE)) return;

      if (maximized) return;

      ev.preventDefault();
      activePointerCleanupRef.current?.();

      const origin = rectRef.current;
      const winEl = winRef.current;
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      let latestRect = origin;
      let hasMoved = false;

      setInteracting(true);

      const cleanup = startPointerSession({
        captureTarget: ev.currentTarget,
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        onMove: ({ dx, dy }) => {
          const next = clampSystemWindowRect(
            {
              x: origin.x + dx,
              y: origin.y + dy,
              width: origin.width,
              height: origin.height,
            },
            workArea,
            minWidth,
            minHeight,
          );
          latestRect = next;
          rectRef.current = next;
          hasMoved = true;
          if (winEl) {
            const tx = next.x - origin.x;
            const ty = next.y - origin.y;
            winEl.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
          }
        },
        onUp: () => {
          if (hasMoved && winEl) {
            winEl.style.left = `${latestRect.x}px`;
            winEl.style.top = `${latestRect.y}px`;
          }
          if (winEl) {
            winEl.style.transform = '';
          }
          if (hasMoved) {
            setRect(latestRect);
          }
          persistedRects.set(windowId, latestRect);
        },
        onCancel: () => {
          rectRef.current = origin;
          if (winEl) {
            winEl.style.transform = '';
          }
        },
        onEnd: () => {
          setInteracting(false);
          if (activePointerCleanupRef.current === cleanup) {
            activePointerCleanupRef.current = null;
          }
        },
      });
      activePointerCleanupRef.current = cleanup;
    },
    [maximized, companionOpen, companionSide, minWidth, minHeight, windowId],
  );

  const handleResizePointerDown = useCallback(
    (edge: ResizeEdge, ev: ReactPointerEvent<HTMLDivElement>) => {
      if (ev.button !== 0 || maximized) return;
      ev.preventDefault();
      ev.stopPropagation();
      activePointerCleanupRef.current?.();

      const origin = rectRef.current;
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      const resizeBounds = {
        minX: workArea.x,
        minY: workArea.y,
        maxRight: workArea.x + workArea.width,
        maxBottom: workArea.y + workArea.height,
      };
      const minW = Math.min(minWidth, workArea.width);
      const minH = Math.min(minHeight, workArea.height);

      setInteracting(true);

      const cleanup = startPointerSession({
        captureTarget: ev.currentTarget,
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        onMove: ({ dx, dy }) => {
          const next = computeMultiEdgeResizeRect(origin, edge, dx, dy, {
            minWidth: minW,
            minHeight: minH,
            bounds: resizeBounds,
            round: true,
          });
          const prev = rectRef.current;
          if (
            next.x === prev.x &&
            next.y === prev.y &&
            next.width === prev.width &&
            next.height === prev.height
          ) {
            return;
          }
          rectRef.current = next;
          setRect(next);
        },
        onUp: () => {
          persistedRects.set(windowId, rectRef.current);
        },
        onEnd: () => {
          setInteracting(false);
          if (activePointerCleanupRef.current === cleanup) {
            activePointerCleanupRef.current = null;
          }
        },
      });
      activePointerCleanupRef.current = cleanup;
    },
    [maximized, minWidth, minHeight, windowId, companionOpen, companionSide],
  );

  const displayRect = maximized
    ? computeSystemWindowWorkArea({ companionOpen, companionSide })
    : rect;
  const isCompactHeader = displayRect.width < COMPACT_HEADER_BREAKPOINT;
  const hasSecondaryActions = Boolean(headerSecondaryActions && headerSecondaryActions.length > 0);
  const showOverflowMenu = hasSecondaryActions && isCompactHeader;

  useEffect(() => {
    if (!open || !showOverflowMenu) {
      setOverflowOpen(false);
    }
  }, [open, showOverflowMenu]);

  useEscapeLayer(
    open && overflowOpen,
    ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL + 5,
    () => {
      setOverflowOpen(false);
      overflowTriggerRef.current?.focus({ preventScroll: true });
      return true;
    },
  );

  if (!open) return null;

  const frameStyle: CSSProperties = {
    left: `${displayRect.x}px`,
    top: `${displayRect.y}px`,
    width: `${displayRect.width}px`,
    height: `${displayRect.height}px`,
    zIndex,
  };

  const overflowMenuContent =
    showOverflowMenu && headerSecondaryActions ? (
      <DropdownMenu.Content
        className="hi0-syswin__overflow-menu arc-ui"
        aria-label={t('stage.window.actionsMenuAria')}
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={10}
        onPointerDown={(ev) => ev.stopPropagation()}
      >
        {headerSecondaryActions.map((action) => (
          <DropdownMenu.Item
            key={action.id}
            className="hi0-syswin__overflow-item"
            disabled={action.disabled}
            onSelect={() => {
              setOverflowOpen(false);
              action.onSelect();
            }}
          >
            {action.icon ? (
              <span className="hi0-syswin__overflow-icon" aria-hidden="true">
                {action.icon}
              </span>
            ) : null}
            <span>{action.label}</span>
          </DropdownMenu.Item>
        ))}
      </DropdownMenu.Content>
    ) : null;

  const actionsMenuContent = (
    <DropdownMenu.Content
      className="hi0-syswin__menu arc-ui"
      aria-label={t('stage.window.actionsMenuAria')}
      side="bottom"
      align="end"
      sideOffset={6}
      collisionPadding={10}
      onPointerDown={(ev) => ev.stopPropagation()}
      onCloseAutoFocus={(ev) => {
        if (skipTriggerFocusRestoreRef.current) {
          skipTriggerFocusRestoreRef.current = false;
          return;
        }
        ev.preventDefault();
        menuTriggerRef.current?.focus({ preventScroll: true });
      }}
    >
      <DropdownMenu.Item className="hi0-syswin__menu-item" onSelect={() => handleSnap('left')}>
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <PanelLeft size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.snapLeft')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item className="hi0-syswin__menu-item" onSelect={() => handleSnap('right')}>
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <PanelRight size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.snapRight')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item className="hi0-syswin__menu-item" onSelect={() => handleSnap('center')}>
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <Square size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.center')}</span>
      </DropdownMenu.Item>

      <DropdownMenu.Separator className="hi0-syswin__menu-sep" />

      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleNudge(-WINDOW_NUDGE_STEP, 0, t('stage.window.moveLeft'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <ArrowLeft size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.moveLeft')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleNudge(WINDOW_NUDGE_STEP, 0, t('stage.window.moveRight'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <ArrowRight size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.moveRight')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleNudge(0, -WINDOW_NUDGE_STEP, t('stage.window.moveUp'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <ArrowUp size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.moveUp')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleNudge(0, WINDOW_NUDGE_STEP, t('stage.window.moveDown'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <ArrowDown size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.moveDown')}</span>
      </DropdownMenu.Item>

      <DropdownMenu.Separator className="hi0-syswin__menu-sep" />

      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleResizeStep(WINDOW_RESIZE_STEP, 0, t('stage.window.wider'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <MoveHorizontal size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.wider')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleResizeStep(-WINDOW_RESIZE_STEP, 0, t('stage.window.narrower'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <MoveHorizontal size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.narrower')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleResizeStep(0, WINDOW_RESIZE_STEP, t('stage.window.taller'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <MoveVertical size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.taller')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={(ev) => {
          ev.preventDefault();
          handleResizeStep(0, -WINDOW_RESIZE_STEP, t('stage.window.shorter'));
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <MoveVertical size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.shorter')}</span>
      </DropdownMenu.Item>

      <DropdownMenu.Separator className="hi0-syswin__menu-sep" />

      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={() => handleResizePreset('compact', t('stage.window.sizeCompact'))}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <Square size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.sizeCompact')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={() => handleResizePreset('medium', t('stage.window.sizeMedium'))}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <Square size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.sizeMedium')}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="hi0-syswin__menu-item"
        disabled={maximized}
        onSelect={() => handleResizePreset('large', t('stage.window.sizeLarge'))}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <Maximize2 size={14} strokeWidth={1.9} />
        </span>
        <span>{t('stage.window.sizeLarge')}</span>
      </DropdownMenu.Item>

      <DropdownMenu.Separator className="hi0-syswin__menu-sep" />

      {maximizable ? (
        <DropdownMenu.Item className="hi0-syswin__menu-item" onSelect={handleToggleMaximize}>
          <span className="hi0-syswin__menu-icon" aria-hidden="true">
            {maximized ? (
              <Minimize2 size={14} strokeWidth={1.9} />
            ) : (
              <Maximize2 size={14} strokeWidth={1.9} />
            )}
          </span>
          <span>{maximized ? t('stage.window.restore') : t('stage.window.maximize')}</span>
        </DropdownMenu.Item>
      ) : null}

      {onMinimize ? (
        <DropdownMenu.Item
          className="hi0-syswin__menu-item"
          onSelect={() => {
            skipTriggerFocusRestoreRef.current = true;
            onMinimize();
          }}
        >
          <span className="hi0-syswin__menu-icon" aria-hidden="true">
            <Minus size={14} strokeWidth={2} />
          </span>
          <span>{t('stage.window.minimize')}</span>
        </DropdownMenu.Item>
      ) : null}

      <DropdownMenu.Item
        className="hi0-syswin__menu-item hi0-syswin__menu-item--danger"
        onSelect={() => {
          skipTriggerFocusRestoreRef.current = true;
          onClose();
        }}
      >
        <span className="hi0-syswin__menu-icon" aria-hidden="true">
          <X size={14} strokeWidth={2} />
        </span>
        <span>{t('common.close')}</span>
      </DropdownMenu.Item>
    </DropdownMenu.Content>
  );

  const hasActionsSlot = Boolean(headerActions || hasSecondaryActions);

  return (
    <section
      ref={winRef}
      role="region"
      tabIndex={-1}
      aria-label={ariaLabelledBy ? undefined : title}
      aria-labelledby={ariaLabelledBy}
      className={className ? `hi0-syswin ${className}` : 'hi0-syswin'}
      data-system-window={windowId}
      data-focused={focused ? 'true' : 'false'}
      data-maximized={maximized ? 'true' : 'false'}
      data-interacting={interacting ? 'true' : 'false'}
      data-compact-header={isCompactHeader ? 'true' : undefined}
      style={frameStyle}
      onPointerDownCapture={() => {
        pointerFocusRef.current = true;
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          if (pointerFocusRafRef.current !== null) {
            window.cancelAnimationFrame(pointerFocusRafRef.current);
          }
          pointerFocusRafRef.current = window.requestAnimationFrame(() => {
            pointerFocusRafRef.current = null;
            pointerFocusRef.current = false;
          });
        } else {
          queueMicrotask(() => {
            pointerFocusRef.current = false;
          });
        }
        onFocus?.();
      }}
      onFocusCapture={() => {
        if (!focused) {
          onFocus?.();
        }
      }}
      onKeyDown={(ev) => {
        if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) {
          const target = ev.target as HTMLElement | null;
          if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
          ev.preventDefault();
          onFocus?.();
          setMenuOpen(true);
        }
      }}
      {...dataAttributes}
    >
      <header
        className="hi0-syswin__bar"
        data-syswin-drag="true"
        onPointerDown={handleTitlebarPointerDown}
        onContextMenu={(ev) => {
          const target = ev.target as HTMLElement | null;
          if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
          ev.preventDefault();
          onFocus?.();
          setMenuOpen(true);
        }}
        onDoubleClick={(ev) => {
          const target = ev.target as HTMLElement | null;
          if (target?.closest(INTERACTIVE_DRAG_EXCLUDE)) return;
          handleToggleMaximize();
        }}
      >
        <SystemWindowContext.Provider value={systemWindowContext}>
          <SystemWindowWidthContext.Provider value={displayRect.width}>
          <div className="hi0-syswin__brand">
            {headerLeading}
            {icon ? (
              <span className="hi0-syswin__icon" aria-hidden="true">
                {icon}
              </span>
            ) : null}
            <span className="hi0-syswin__title">{title}</span>
          </div>

          {headerCenter ? <div className="hi0-syswin__center">{headerCenter}</div> : null}

          <div className="hi0-syswin__right">
            {hasActionsSlot ? (
              <div className="hi0-syswin__actions">
                {headerActions}
                {hasSecondaryActions && !showOverflowMenu && headerSecondaryActions
                  ? headerSecondaryActions.map((action) => (
                      <ChromeButton
                        key={action.id}
                        type="button"
                        className={action.className}
                        disabled={action.disabled}
                        title={action.title ?? action.label}
                        onClick={action.onSelect}
                      >
                        {action.icon}
                        <span>{action.label}</span>
                      </ChromeButton>
                    ))
                  : null}
                {showOverflowMenu ? (
                  <DropdownMenu.Root
                    open={overflowOpen}
                    onOpenChange={setOverflowOpen}
                    modal={false}
                  >
                    <DropdownMenu.Trigger asChild>
                      <ChromeButton
                        ref={overflowTriggerRef}
                        type="button"
                        className="hi0-syswin__ctrl hi0-syswin__overflow-trigger"
                        data-open={overflowOpen ? 'true' : 'false'}
                        data-syswin-overflow="true"
                        aria-label={t('stage.window.actionsMenuAria')}
                        title={t('stage.window.actionsMenuAria')}
                        onPointerDown={(ev) => ev.stopPropagation()}
                      >
                        <MoreVertical size={14} strokeWidth={2} aria-hidden="true" />
                      </ChromeButton>
                    </DropdownMenu.Trigger>
                    {typeof document === 'undefined' || !document.body ? (
                      overflowMenuContent
                    ) : (
                      <DropdownMenu.Portal>{overflowMenuContent}</DropdownMenu.Portal>
                    )}
                  </DropdownMenu.Root>
                ) : null}
              </div>
            ) : null}

            <div className="hi0-syswin__controls">
              <DropdownMenu.Root
                open={menuOpen}
                onOpenChange={(nextOpen) => {
                  if (nextOpen) {
                    onFocus?.();
                  }
                  setMenuOpen(nextOpen);
                }}
                modal={false}
              >
                <DropdownMenu.Trigger asChild>
                  <ChromeButton
                    ref={menuTriggerRef}
                    type="button"
                    className="hi0-syswin__menu-trigger"
                    aria-label={t('stage.window.actionsMenuAria')}
                    title={t('stage.window.actionsMenuAria')}
                    onPointerDown={(ev) => ev.stopPropagation()}
                  >
                    {t('stage.window.actionsMenuAria')}
                  </ChromeButton>
                </DropdownMenu.Trigger>
                {typeof document === 'undefined' ? (
                  actionsMenuContent
                ) : (
                  <DropdownMenu.Portal>{actionsMenuContent}</DropdownMenu.Portal>
                )}
              </DropdownMenu.Root>

              {onMinimize ? (
                <ChromeButton
                  type="button"
                  className="hi0-syswin__ctrl"
                  aria-label={t('stage.window.minimize')}
                  title={t('stage.window.minimize')}
                  onClick={onMinimize}
                >
                  <Minus size={13} strokeWidth={2} aria-hidden="true" />
                </ChromeButton>
              ) : null}

              {maximizable ? (
                <ToggleButton
                  pressed={maximized}
                  className="hi0-syswin__ctrl"
                  aria-label={t('stage.window.maximize')}
                  title={t('stage.window.maximize')}
                  onClick={handleToggleMaximize}
                >
                  {maximized ? (
                    <Minimize2 size={12.5} strokeWidth={1.9} aria-hidden="true" />
                  ) : (
                    <Maximize2 size={12.5} strokeWidth={1.9} aria-hidden="true" />
                  )}
                </ToggleButton>
              ) : null}

              <ChromeButton
                type="button"
                className="hi0-syswin__ctrl hi0-syswin__ctrl--close"
                aria-label={closeAriaLabel || t('common.close')}
                title={closeAriaLabel || t('common.close')}
                onClick={onClose}
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </ChromeButton>
            </div>
          </div>
          </SystemWindowWidthContext.Provider>
        </SystemWindowContext.Provider>
      </header>

      <div className={bodyClassName ? `hi0-syswin__body ${bodyClassName}` : 'hi0-syswin__body'}>
        <SystemWindowContext.Provider value={systemWindowContext}>
          <SystemWindowWidthContext.Provider value={displayRect.width}>
            {children}
          </SystemWindowWidthContext.Provider>
        </SystemWindowContext.Provider>
      </div>

      {!maximized
        ? RESIZE_EDGES.map((edge) => (
            <div
              key={edge}
              className="hi0-syswin__resize"
              data-edge={edge}
              aria-hidden="true"
              onPointerDown={(ev) => handleResizePointerDown(edge, ev)}
            />
          ))
        : null}
    </section>
  );
}
