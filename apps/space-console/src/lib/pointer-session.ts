import { createRafCoalescer, type RafCoalescer, type RafScheduler } from '../window-layout';

export interface PointerSessionPoint {
  clientX: number;
  clientY: number;
  dx: number;
  dy: number;
}

export interface PointerCaptureTarget {
  setPointerCapture(pointerId: number): void;
  releasePointerCapture(pointerId: number): void;
  hasPointerCapture?(pointerId: number): boolean;
}

export type PointerSessionEndReason = 'up' | 'cancel' | 'lostcapture' | 'cleanup';

export interface PointerSessionOptions {
  /** EventTarget to register pointermove/pointerup/pointercancel listeners on (defaults to window). */
  target?: EventTarget;
  /** Optional element on which to acquire and release pointer capture. */
  captureTarget?: PointerCaptureTarget | null;
  /** Pointer ID to capture and filter events against. */
  pointerId?: number;
  /** Initial pointer X coordinate (defaults to 0). */
  startX?: number;
  /** Initial pointer Y coordinate (defaults to 0). */
  startY?: number;
  /** Minimum Euclidean distance in pixels before drag starts and onMove fires (defaults to 0). */
  dragThreshold?: number;
  /** Coalesce pointermove callbacks with createRafCoalescer (defaults to true when onMove is provided). */
  coalesceFrames?: boolean;
  /** Optional rAF scheduler override for deterministic unit tests. */
  rafScheduler?: RafScheduler;
  /** Listen for lostpointercapture to cancel the session (defaults to true when captureTarget is an EventTarget). */
  listenLostPointerCapture?: boolean;
  /** Called once when pointer movement first meets or exceeds dragThreshold (or on first move if threshold <= 0). */
  onDragStart?: (point: PointerSessionPoint) => void;
  /** Called for each pointer move (coalesced per animation frame when coalesceFrames is true). */
  onMove?: (point: PointerSessionPoint) => void;
  /** Called on pointerup after any pending coalesced frame has been flushed and listeners/capture are released. */
  onUp?: (info: { moved: boolean }) => void;
  /** Called on pointercancel, lostpointercapture, or manual cleanup() after pending frames are canceled. */
  onCancel?: (info: { moved: boolean; reason: Exclude<PointerSessionEndReason, 'up'> }) => void;
  /** Called once on every termination path after listeners are removed and pointer capture is released. */
  onEnd?: (info: { moved: boolean; reason: PointerSessionEndReason }) => void;
}

function isEventTarget(value: unknown): value is EventTarget {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as EventTarget).addEventListener === 'function' &&
    typeof (value as EventTarget).removeEventListener === 'function'
  );
}

/**
 * Start a framework-agnostic DOM pointer drag/pan/resize session with optional pointer capture,
 * pointerId filtering, drag-distance thresholding, rAF coalescing, and lostpointercapture handling.
 * Returns an idempotent cleanup function suitable for unmount or re-entry teardown.
 */
export function startPointerSession(options: PointerSessionOptions): () => void {
  const {
    target = window,
    captureTarget = null,
    pointerId,
    startX = 0,
    startY = 0,
    dragThreshold = 0,
    coalesceFrames = true,
    rafScheduler,
    listenLostPointerCapture,
    onDragStart,
    onMove,
    onUp,
    onCancel,
    onEnd,
  } = options;

  let moved = false;
  let finished = false;

  const captureIsEventTarget = isEventTarget(captureTarget);
  const shouldListenLostCapture = listenLostPointerCapture ?? captureIsEventTarget;
  const lostCaptureTarget: EventTarget | null = shouldListenLostCapture
    ? captureIsEventTarget
      ? captureTarget
      : target
    : null;

  if (captureTarget && pointerId !== undefined) {
    try {
      captureTarget.setPointerCapture(pointerId);
    } catch {
      // Ignore synthetic events without an active pointer
    }
  }

  const rafBatch: RafCoalescer<PointerSessionPoint> | null =
    onMove && coalesceFrames
      ? createRafCoalescer<PointerSessionPoint>(onMove, rafScheduler)
      : null;

  const matchesPointer = (ev: Event): boolean => {
    if (pointerId === undefined) return true;
    return (ev as PointerEvent).pointerId === pointerId;
  };

  const handleMove = (ev: Event) => {
    if (finished || !matchesPointer(ev)) return;
    const mv = ev as PointerEvent;
    const dx = mv.clientX - startX;
    const dy = mv.clientY - startY;
    if (!moved && dragThreshold > 0 && Math.hypot(dx, dy) < dragThreshold) {
      return;
    }
    const point: PointerSessionPoint = {
      clientX: mv.clientX,
      clientY: mv.clientY,
      dx,
      dy,
    };
    if (!moved) {
      moved = true;
      onDragStart?.(point);
    }
    if (rafBatch) {
      rafBatch.schedule(point);
    } else {
      onMove?.(point);
    }
  };

  const finish = (reason: PointerSessionEndReason) => {
    if (finished) return;
    finished = true;

    target.removeEventListener('pointermove', handleMove);
    target.removeEventListener('pointerup', handleUp);
    target.removeEventListener('pointercancel', handleCancel);
    if (lostCaptureTarget) {
      lostCaptureTarget.removeEventListener('lostpointercapture', handleLostCapture);
    }

    if (reason === 'up') {
      rafBatch?.flush();
    } else {
      rafBatch?.cancel();
    }

    if (captureTarget && pointerId !== undefined) {
      try {
        if (
          typeof captureTarget.hasPointerCapture !== 'function' ||
          captureTarget.hasPointerCapture(pointerId)
        ) {
          captureTarget.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore release failure
      }
    }

    if (reason === 'up') {
      onUp?.({ moved });
    } else {
      onCancel?.({ moved, reason });
    }
    onEnd?.({ moved, reason });
  };

  const handleUp = (ev: Event) => {
    if (!matchesPointer(ev)) return;
    finish('up');
  };

  const handleCancel = (ev: Event) => {
    if (!matchesPointer(ev)) return;
    finish('cancel');
  };

  const handleLostCapture = (ev: Event) => {
    if (!matchesPointer(ev)) return;
    finish('lostcapture');
  };

  target.addEventListener('pointermove', handleMove);
  target.addEventListener('pointerup', handleUp);
  target.addEventListener('pointercancel', handleCancel);
  if (lostCaptureTarget) {
    lostCaptureTarget.addEventListener('lostpointercapture', handleLostCapture);
  }

  return () => {
    finish('cleanup');
  };
}
