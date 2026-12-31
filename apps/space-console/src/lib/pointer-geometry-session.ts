import type { RafScheduler, WindowRect } from '../window-layout';
import {
  startPointerSession,
  type PointerCaptureTarget,
  type PointerSessionEndReason,
} from './pointer-session';

export interface GeometryStyleTarget {
  style: {
    left: string;
    top: string;
    width: string;
    height: string;
    transform: string;
  };
}

interface SavedInlineGeometry {
  left: string;
  top: string;
  width: string;
  height: string;
}

export interface ImperativeGeometryCommitInfo {
  changed: boolean;
}

export interface ImperativeDragSessionOptions {
  /** Window element whose inline transform/position styles are mutated directly during drag. */
  element: GeometryStyleTarget | null | undefined;
  /** Starting rectangle captured on pointerdown. */
  origin: WindowRect;
  /** Compute the clamped rectangle for the current pointer delta. */
  clampRect: (origin: WindowRect, dx: number, dy: number) => WindowRect;
  /** EventTarget to register pointermove/pointerup/pointercancel listeners on (defaults to window). */
  target?: EventTarget;
  /** Optional element on which to acquire and release pointer capture. */
  captureTarget?: PointerCaptureTarget | null;
  /** Pointer ID to capture and filter events against. */
  pointerId?: number;
  /** Initial pointer X coordinate. */
  startX: number;
  /** Initial pointer Y coordinate. */
  startY: number;
  /** Optional rAF scheduler override for deterministic unit tests. */
  rafScheduler?: RafScheduler;
  /** Listen for lostpointercapture to cancel the session. */
  listenLostPointerCapture?: boolean;
  /** Called after each deduplicated imperative DOM frame update. */
  onFrame?: (rect: WindowRect) => void;
  /** Called once on pointerup after inline position is finalized and transform is cleared. */
  onCommit: (rect: WindowRect, info: ImperativeGeometryCommitInfo) => void;
  /** Called on pointercancel, lostpointercapture, or cleanup after original inline styles are restored. */
  onCancel?: (origin: WindowRect, reason: Exclude<PointerSessionEndReason, 'up'>) => void;
  /** Called once on every termination path. */
  onEnd?: (info: { moved: boolean; reason: PointerSessionEndReason }) => void;
}

export interface ImperativeResizeSessionOptions {
  /** Window element whose inline position/size styles are mutated directly during resize. */
  element: GeometryStyleTarget | null | undefined;
  /** Starting rectangle captured on pointerdown. */
  origin: WindowRect;
  /** Compute the clamped resized rectangle for the current pointer delta. */
  computeRect: (origin: WindowRect, dx: number, dy: number) => WindowRect;
  /** EventTarget to register pointermove/pointerup/pointercancel listeners on (defaults to window). */
  target?: EventTarget;
  /** Optional element on which to acquire and release pointer capture. */
  captureTarget?: PointerCaptureTarget | null;
  /** Pointer ID to capture and filter events against. */
  pointerId?: number;
  /** Initial pointer X coordinate. */
  startX: number;
  /** Initial pointer Y coordinate. */
  startY: number;
  /** Optional rAF scheduler override for deterministic unit tests. */
  rafScheduler?: RafScheduler;
  /** Listen for lostpointercapture to cancel the session. */
  listenLostPointerCapture?: boolean;
  /** Called after each deduplicated imperative DOM frame update. */
  onFrame?: (rect: WindowRect) => void;
  /** Called once on pointerup. */
  onCommit: (rect: WindowRect, info: ImperativeGeometryCommitInfo) => void;
  /** Called on pointercancel, lostpointercapture, or cleanup after original inline styles are restored. */
  onCancel?: (origin: WindowRect, reason: Exclude<PointerSessionEndReason, 'up'>) => void;
  /** Called once on every termination path. */
  onEnd?: (info: { moved: boolean; reason: PointerSessionEndReason }) => void;
}

function isSameWindowRect(a: WindowRect, b: WindowRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function snapshotInlineGeometry(el: GeometryStyleTarget | null | undefined): SavedInlineGeometry | null {
  if (!el) return null;
  return {
    left: el.style.left,
    top: el.style.top,
    width: el.style.width,
    height: el.style.height,
  };
}

function restoreInlineGeometry(
  el: GeometryStyleTarget | null | undefined,
  saved: SavedInlineGeometry | null,
): void {
  if (!el) return;
  if (saved) {
    el.style.left = saved.left;
    el.style.top = saved.top;
    el.style.width = saved.width;
    el.style.height = saved.height;
  }
  el.style.transform = '';
}

function applyInlineRect(el: GeometryStyleTarget | null | undefined, rect: WindowRect): void {
  if (!el) return;
  el.style.left = `${rect.x}px`;
  el.style.top = `${rect.y}px`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
}

/**
 * Create a stateful integer dimension deduplicator for resize streams (such as Wayland
 * `xdg_toplevel.configure` requests). Returns the rounded `{ width, height }` pair only
 * when at least one integer dimension differs from the previous accepted pair.
 */
export function createDimensionDeduplicator(
  initialWidth?: number,
  initialHeight?: number,
): (width: number, height: number) => { width: number; height: number } | null {
  let lastWidth: number | null =
    initialWidth !== undefined && Number.isFinite(initialWidth) ? Math.round(initialWidth) : null;
  let lastHeight: number | null =
    initialHeight !== undefined && Number.isFinite(initialHeight) ? Math.round(initialHeight) : null;

  return (width: number, height: number) => {
    const roundedWidth = Math.round(width);
    const roundedHeight = Math.round(height);
    if (roundedWidth === lastWidth && roundedHeight === lastHeight) {
      return null;
    }
    lastWidth = roundedWidth;
    lastHeight = roundedHeight;
    return { width: roundedWidth, height: roundedHeight };
  };
}

/**
 * Run a GPU-accelerated imperative drag session using `translate3d` on `element` during
 * pointer movement, deduplicating unchanged clamped rectangles, committing final coordinates
 * once on `pointerup`, and restoring pre-session inline styles on cancel/cleanup.
 */
export function startImperativeDragSession(options: ImperativeDragSessionOptions): () => void {
  const {
    element,
    origin,
    clampRect,
    target,
    captureTarget,
    pointerId,
    startX,
    startY,
    rafScheduler,
    listenLostPointerCapture,
    onFrame,
    onCommit,
    onCancel,
    onEnd,
  } = options;

  const savedStyle = snapshotInlineGeometry(element);
  let latestRect: WindowRect = origin;

  return startPointerSession({
    target,
    captureTarget,
    pointerId,
    startX,
    startY,
    rafScheduler,
    listenLostPointerCapture,
    onMove: ({ dx, dy }) => {
      const next = clampRect(origin, dx, dy);
      if (isSameWindowRect(next, latestRect)) {
        return;
      }
      latestRect = next;
      if (element) {
        const tx = next.x - origin.x;
        const ty = next.y - origin.y;
        element.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      }
      onFrame?.(next);
    },
    onUp: () => {
      const changed = !isSameWindowRect(latestRect, origin);
      if (element) {
        if (changed) {
          element.style.left = `${latestRect.x}px`;
          element.style.top = `${latestRect.y}px`;
        }
        element.style.transform = '';
      }
      onCommit(latestRect, { changed });
    },
    onCancel: ({ reason }) => {
      latestRect = origin;
      restoreInlineGeometry(element, savedStyle);
      onCancel?.(origin, reason);
    },
    onEnd,
  });
}

/**
 * Run an imperative DOM resize session mutating inline `left`, `top`, `width`, and `height`
 * directly on `element` during pointer movement with clamped-rect deduplication, deferring
 * React state commits until `pointerup`, and restoring pre-session inline styles on cancel/cleanup.
 */
export function startImperativeResizeSession(options: ImperativeResizeSessionOptions): () => void {
  const {
    element,
    origin,
    computeRect,
    target,
    captureTarget,
    pointerId,
    startX,
    startY,
    rafScheduler,
    listenLostPointerCapture,
    onFrame,
    onCommit,
    onCancel,
    onEnd,
  } = options;

  const savedStyle = snapshotInlineGeometry(element);
  let latestRect: WindowRect = origin;

  return startPointerSession({
    target,
    captureTarget,
    pointerId,
    startX,
    startY,
    rafScheduler,
    listenLostPointerCapture,
    onMove: ({ dx, dy }) => {
      const next = computeRect(origin, dx, dy);
      if (isSameWindowRect(next, latestRect)) {
        return;
      }
      latestRect = next;
      applyInlineRect(element, next);
      onFrame?.(next);
    },
    onUp: () => {
      const changed = !isSameWindowRect(latestRect, origin);
      onCommit(latestRect, { changed });
    },
    onCancel: ({ reason }) => {
      latestRect = origin;
      restoreInlineGeometry(element, savedStyle);
      onCancel?.(origin, reason);
    },
    onEnd,
  });
}
