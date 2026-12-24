import {
  useCallback,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

export interface UseWindowDragOptions {
  /**
   * Optional CSS selector for interactive descendants that should not trigger
   * native window dragging or double-click zoom.
   */
  excludeSelector?: string;
  /** Stop propagation of mouseDown and doubleClick events when handled. */
  stopPropagation?: boolean;
}

export interface WindowDragHandlers {
  onMouseDown: (ev: ReactMouseEvent<HTMLElement>) => void;
  onDoubleClick: (ev: ReactMouseEvent<HTMLElement>) => void;
}

/**
 * Shared desktop-shell window drag & double-click zoom handlers matching
 * ShellWindowChrome and Hi0Onboarding.
 */
export function useWindowDrag(options?: UseWindowDragOptions): WindowDragHandlers {
  const excludeSelector = options?.excludeSelector;
  const stopPropagation = options?.stopPropagation ?? false;

  const onMouseDown = useCallback(
    (ev: ReactMouseEvent<HTMLElement>) => {
      if (excludeSelector) {
        const target = ev.target as HTMLElement | null;
        if (target?.closest?.(excludeSelector)) return;
      }
      if (stopPropagation) {
        ev.stopPropagation();
      }
      if (ev.button !== 0) return;
      window.hi0Native?.startWindowDrag?.();
    },
    [excludeSelector, stopPropagation],
  );

  const onDoubleClick = useCallback(
    (ev: ReactMouseEvent<HTMLElement>) => {
      if (excludeSelector) {
        const target = ev.target as HTMLElement | null;
        if (target?.closest?.(excludeSelector)) return;
      }
      if (stopPropagation) {
        ev.stopPropagation();
      }
      window.hi0Native?.toggleWindowZoom?.();
    },
    [excludeSelector, stopPropagation],
  );

  return { onMouseDown, onDoubleClick };
}

export interface OverlayDragStripProps {
  className?: string;
  style?: CSSProperties;
  zIndex?: number;
}

/**
 * Invisible top 36px native desktop-shell drag strip mounted inside full-viewport
 * overlays. Pointer events are enabled only on macOS (`left: 78px`) and Windows
 * (`right: 138px`) via `.hi0-overlay-drag-strip`, and all pointer/mouse/click
 * events are stopped from bubbling so underlying backdrops or shields do not
 * dismiss or intercept top-strip drags.
 */
export function OverlayDragStrip({ className, style, zIndex }: OverlayDragStripProps) {
  const { onMouseDown, onDoubleClick } = useWindowDrag({ stopPropagation: true });

  const handlePointerDown = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    ev.stopPropagation();
  }, []);

  const handleClick = useCallback((ev: ReactMouseEvent<HTMLDivElement>) => {
    ev.stopPropagation();
  }, []);

  const mergedStyle: CSSProperties | undefined =
    zIndex !== undefined ? { ...style, zIndex } : style;

  return (
    <div
      className={className ? `hi0-overlay-drag-strip ${className}` : 'hi0-overlay-drag-strip'}
      style={mergedStyle}
      aria-hidden="true"
      onPointerDown={handlePointerDown}
      onMouseDown={onMouseDown}
      onClick={handleClick}
      onDoubleClick={onDoubleClick}
    />
  );
}
