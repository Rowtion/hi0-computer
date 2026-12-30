import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { Maximize2, Minimize2, Minus, MoreVertical, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton, DropdownMenu } from '../ui';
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

type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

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
 * - Focus inside a system window: only that window handles Escape.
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
  if (owner) return owner.getAttribute('data-system-window') === windowId;
  return false;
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
  const [maximized, setMaximized] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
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

  const winRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  const prevCompanionOpenRef = useRef(companionOpen);
  const preCompanionRectRef = useRef<SystemWindowRect | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);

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
        return clamped;
      });
      prevOpenRef.current = true;
    };

    syncToViewport();
    window.addEventListener('resize', syncToViewport);
    return () => window.removeEventListener('resize', syncToViewport);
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
    setMaximized((prev) => !prev);
  }, [maximizable, onFocus]);

  const handleTitlebarPointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLElement>) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest(INTERACTIVE_DRAG_EXCLUDE)) return;

      onFocus?.();
      if (maximized) return;

      ev.preventDefault();
      const pointerId = ev.pointerId;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const origin = rectRef.current;
      const dragEl = ev.currentTarget;

      try {
        dragEl.setPointerCapture(pointerId);
      } catch {
        // Ignore synthetic events without active pointer
      }
      setInteracting(true);

      const onMove = (moveEv: PointerEvent) => {
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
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
        rectRef.current = next;
        setRect(next);
      };

      const onUp = () => {
        setInteracting(false);
        persistedRects.set(windowId, rectRef.current);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        try {
          if (dragEl.hasPointerCapture(pointerId)) {
            dragEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release failure
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [onFocus, maximized, companionOpen, companionSide, minWidth, minHeight, windowId],
  );

  const handleResizePointerDown = useCallback(
    (edge: ResizeEdge, ev: ReactPointerEvent<HTMLDivElement>) => {
      if (ev.button !== 0 || maximized) return;
      ev.preventDefault();
      ev.stopPropagation();
      onFocus?.();

      const pointerId = ev.pointerId;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const origin = rectRef.current;
      const handleEl = ev.currentTarget;
      const workArea = computeSystemWindowWorkArea({ companionOpen, companionSide });
      const waRight = workArea.x + workArea.width;
      const waBottom = workArea.y + workArea.height;

      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        // Ignore synthetic events
      }
      setInteracting(true);

      const onMove = (moveEv: PointerEvent) => {
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        const minW = Math.min(minWidth, workArea.width);
        const minH = Math.min(minHeight, workArea.height);

        let nextX = origin.x;
        let nextY = origin.y;
        let nextW = origin.width;
        let nextH = origin.height;

        if (edge.includes('e')) {
          nextW = Math.max(minW, Math.min(waRight - origin.x, origin.width + dx));
        }
        if (edge.includes('s')) {
          nextH = Math.max(minH, Math.min(waBottom - origin.y, origin.height + dy));
        }
        if (edge.includes('w')) {
          const right = origin.x + origin.width;
          const proposedW = Math.max(minW, Math.min(right - workArea.x, origin.width - dx));
          nextX = right - proposedW;
          nextW = proposedW;
        }
        if (edge.includes('n')) {
          const bottom = origin.y + origin.height;
          const proposedH = Math.max(minH, Math.min(bottom - workArea.y, origin.height - dy));
          nextY = bottom - proposedH;
          nextH = proposedH;
        }

        const next: SystemWindowRect = {
          x: Math.round(nextX),
          y: Math.round(nextY),
          width: Math.round(nextW),
          height: Math.round(nextH),
        };
        rectRef.current = next;
        setRect(next);
      };

      const onUp = () => {
        setInteracting(false);
        persistedRects.set(windowId, rectRef.current);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        try {
          if (handleEl.hasPointerCapture(pointerId)) {
            handleEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release failure
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [maximized, onFocus, minWidth, minHeight, windowId, companionOpen, companionSide],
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

  const hasActionsSlot = Boolean(headerActions || hasSecondaryActions);

  return (
    <SystemWindowWidthContext.Provider value={displayRect.width}>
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
          onFocus?.();
        }}
        {...dataAttributes}
      >
        <header
          className="hi0-syswin__bar"
          data-syswin-drag="true"
          onPointerDown={handleTitlebarPointerDown}
          onDoubleClick={(ev) => {
            const target = ev.target as HTMLElement | null;
            if (target?.closest(INTERACTIVE_DRAG_EXCLUDE)) return;
            handleToggleMaximize();
          }}
        >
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
                <ChromeButton
                  type="button"
                  className="hi0-syswin__ctrl"
                  aria-label={t('stage.window.maximizeToggle')}
                  title={t('stage.window.maximizeToggle')}
                  onClick={handleToggleMaximize}
                >
                  {maximized ? (
                    <Minimize2 size={12.5} strokeWidth={1.9} aria-hidden="true" />
                  ) : (
                    <Maximize2 size={12.5} strokeWidth={1.9} aria-hidden="true" />
                  )}
                </ChromeButton>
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
        </header>

        <div className={bodyClassName ? `hi0-syswin__body ${bodyClassName}` : 'hi0-syswin__body'}>
          {children}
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
    </SystemWindowWidthContext.Provider>
  );
}
