import {
  startPointerSession,
  type PointerCaptureTarget,
  type PointerSessionPoint,
} from '../lib/pointer-session';
import type { RafScheduler } from '../window-layout';
import {
  getViewportSize,
  snapPointToMagneticAnchor,
  type MagneticAnchorTarget,
  type SpiritOrbAnchor,
  type ViewportSize,
} from './spirit-orb-geometry';

const SPIRIT_ORB_DRAG_THRESHOLD_PX = 6;

export interface StartSpiritOrbDragOptions {
  /** EventTarget to listen on (defaults to window via startPointerSession). */
  target?: EventTarget;
  /** Element on which to acquire and release pointer capture (typically the orb button). */
  captureTarget: PointerCaptureTarget | null;
  /** `.hi0-spirit-shell` DOM element whose `style.transform` is mutated directly per animation frame. */
  shellElement: HTMLElement | null;
  pointerId: number;
  startX: number;
  startY: number;
  originCenterX: number;
  originCenterY: number;
  viewport: ViewportSize;
  topIslandVisible: boolean;
  /** When true (e.g. during abyss/reveal transitions), dragging is disabled while clicks still work. */
  dragDisabled?: boolean;
  /** Optional rAF scheduler override for deterministic tests. */
  rafScheduler?: RafScheduler;
  /** Called once synchronously when pointer movement first crosses the 6px drag threshold. */
  onDragStart?: () => void;
  /** Called only when the nearest magnetic snap anchor changes (and with `null` on drop/cancel). */
  onSnapAnchorChange: (anchor: SpiritOrbAnchor | null) => void;
  /** Called on pointerup when movement stayed below the drag threshold. */
  onClick?: () => void;
  /** Called on pointerup after a drag with the snapped magnetic target and current viewport. */
  onDrop?: (result: { viewport: ViewportSize; snapped: MagneticAnchorTarget }) => void;
  /** Called on pointercancel, lostpointercapture, or manual cleanup (blur, hidden tab, unmount). */
  onAbort?: () => void;
  /** Called once on every termination path after listeners and pointer capture are released. */
  onEnd?: () => void;
}

/**
 * Starts a rAF-coalesced Spirit Orb drag session using `startPointerSession`.
 * Mutates `shellElement.style.transform` directly on each animation frame so `SpiritOrbDock`
 * only commits React state on drag start, discrete magnetic snap-anchor changes, and drop/cancel.
 */
export function startSpiritOrbDrag(options: StartSpiritOrbDragOptions): () => void {
  const {
    target,
    captureTarget,
    shellElement,
    pointerId,
    startX,
    startY,
    originCenterX,
    originCenterY,
    viewport,
    topIslandVisible,
    dragDisabled = false,
    rafScheduler,
    onDragStart,
    onSnapAnchorChange,
    onClick,
    onDrop,
    onAbort,
    onEnd,
  } = options;

  let currentSnapAnchor: SpiritOrbAnchor | null = null;
  let lastDx = 0;
  let lastDy = 0;

  const updateSnapAnchor = (dx: number, dy: number) => {
    const nextAnchor = snapPointToMagneticAnchor(
      originCenterX + dx,
      originCenterY + dy,
      viewport,
      { topIslandVisible },
    ).anchor;
    if (nextAnchor !== currentSnapAnchor) {
      currentSnapAnchor = nextAnchor;
      onSnapAnchorChange(nextAnchor);
    }
  };

  const clearDragVisuals = () => {
    if (shellElement) {
      shellElement.style.transform = '';
    }
    if (currentSnapAnchor !== null) {
      currentSnapAnchor = null;
      onSnapAnchorChange(null);
    }
  };

  return startPointerSession({
    target,
    captureTarget,
    pointerId,
    startX,
    startY,
    dragThreshold: dragDisabled ? Number.POSITIVE_INFINITY : SPIRIT_ORB_DRAG_THRESHOLD_PX,
    coalesceFrames: true,
    rafScheduler,
    onDragStart: (point: PointerSessionPoint) => {
      lastDx = point.dx;
      lastDy = point.dy;
      onDragStart?.();
      updateSnapAnchor(point.dx, point.dy);
    },
    onMove: (point: PointerSessionPoint) => {
      lastDx = point.dx;
      lastDy = point.dy;
      if (shellElement) {
        shellElement.style.transform = `translate3d(${point.dx}px, ${point.dy}px, 0)`;
      }
      updateSnapAnchor(point.dx, point.dy);
    },
    onUp: ({ moved }) => {
      clearDragVisuals();
      if (!moved) {
        onClick?.();
        return;
      }
      const currentVp = getViewportSize();
      const snapped = snapPointToMagneticAnchor(
        originCenterX + lastDx,
        originCenterY + lastDy,
        currentVp,
        { topIslandVisible },
      );
      onDrop?.({ viewport: currentVp, snapped });
    },
    onCancel: () => {
      clearDragVisuals();
      onAbort?.();
    },
    onEnd: () => {
      onEnd?.();
    },
  });
}
