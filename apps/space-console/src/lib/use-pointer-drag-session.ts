import { useEffect, useLayoutEffect, useRef } from 'react';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type PointerDragEndReason =
  | 'pointerup'
  | 'pointercancel'
  | 'lostpointercapture'
  | 'blur'
  | 'buttons-released'
  | 'disabled'
  | 'replaced'
  | 'unmount'
  | 'manual';

export interface PointerDragMoveInfo {
  event: PointerEvent;
  pointerId: number;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  dx: number;
  dy: number;
  moved: boolean;
}

export interface PointerDragEndInfo {
  reason: PointerDragEndReason;
  event: PointerEvent | FocusEvent | null;
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  dx: number;
  dy: number;
  moved: boolean;
}

interface PointerDragStartEvent {
  pointerId: number;
  button: number;
  clientX: number;
  clientY: number;
  buttons?: number;
  isTrusted?: boolean;
  currentTarget?: EventTarget | null;
}

export interface PointerDragCaptureTarget {
  setPointerCapture?: (pointerId: number) => void;
  hasPointerCapture?: (pointerId: number) => boolean;
  releasePointerCapture?: (pointerId: number) => void;
  addEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
}

interface PointerDragSessionStartOptions {
  /** Allowed mouse buttons for starting the session. Defaults to `[0]` (primary button). */
  allowedButtons?: readonly number[];
  /** Minimum pointer travel in px before `onDragStart` / `onMove` fire and `moved` becomes true. Defaults to `0`. */
  thresholdPx?: number;
  /** Optional explicit capture target. Defaults to `ev.currentTarget`. */
  captureTarget?: PointerDragCaptureTarget | null;
  /** Called once when movement first crosses `thresholdPx` (or on first move when `thresholdPx <= 0`). */
  onDragStart?: (info: PointerDragMoveInfo) => void;
  /** Called on every matching `pointermove` once `thresholdPx` has been crossed. */
  onMove?: (info: PointerDragMoveInfo) => void;
  /** Called when the session completes normally on `pointerup`. */
  onCommit?: (info: PointerDragEndInfo) => void;
  /** Called when the session is aborted (`pointercancel`, `lostpointercapture`, `blur`, `buttons-released`, `disabled`, `replaced`, `unmount`, or `manual`). */
  onCancel?: (info: PointerDragEndInfo) => void;
  /** Called on every termination after `onCommit` or `onCancel`. */
  onEnd?: (info: PointerDragEndInfo) => void;
}

export interface UsePointerDragSessionOptions {
  /** When true, rejects new sessions and immediately cancels any active session. */
  disabled?: boolean;
}

export interface PointerDragSessionHandle {
  /** Starts a pointer drag/resize/pan session from a `pointerdown` event. Returns `true` if started. */
  start: (ev: PointerDragStartEvent, options?: PointerDragSessionStartOptions) => boolean;
  /** Immediately cancels any active session. */
  cancel: (reason?: PointerDragEndReason) => void;
  /** Returns `true` while a session is currently active. */
  isActive: () => boolean;
  /** Returns `true` while a session is active and has exceeded its movement threshold. */
  hasMoved: () => boolean;
}

interface PointerDragWindowLike {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
}

interface PointerDragControllerConfig {
  getWindow?: () => PointerDragWindowLike | null | undefined;
  isDisabled?: () => boolean;
}

interface ActiveSessionRecord {
  hasMoved: () => boolean;
  terminate: (reason: PointerDragEndReason, event: PointerEvent | FocusEvent | null) => void;
}

const DEFAULT_ALLOWED_BUTTONS: readonly number[] = [0];

function resolveCaptureTarget(
  explicitTarget: PointerDragCaptureTarget | null | undefined,
  eventCurrentTarget: EventTarget | null | undefined,
): PointerDragCaptureTarget | null {
  const candidate = explicitTarget !== undefined ? explicitTarget : eventCurrentTarget;
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }
  const target = candidate as PointerDragCaptureTarget;
  if (
    typeof target.setPointerCapture !== 'function' &&
    typeof target.addEventListener !== 'function'
  ) {
    return null;
  }
  return target;
}

function trySetPointerCapture(target: PointerDragCaptureTarget | null, pointerId: number): void {
  if (!target || typeof target.setPointerCapture !== 'function') return;
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // Ignore synthetic test events and detached DOM nodes.
  }
}

function tryReleasePointerCapture(target: PointerDragCaptureTarget | null, pointerId: number): void {
  if (!target || typeof target.releasePointerCapture !== 'function') return;
  try {
    const hasCapture =
      typeof target.hasPointerCapture === 'function'
        ? target.hasPointerCapture(pointerId)
        : true;
    if (hasCapture) {
      target.releasePointerCapture(pointerId);
    }
  } catch {
    // Ignore synthetic test events and detached DOM nodes.
  }
}

/**
 * Creates an imperative controller managing pointer capture, window/capture-target listeners,
 * pointerId filtering, zero-button termination, movement thresholds, and commit/cancel teardown.
 */
export function createPointerDragSessionController(
  config: PointerDragControllerConfig = {},
): PointerDragSessionHandle {
  const getWindow =
    config.getWindow ??
    (() => (typeof window !== 'undefined' ? (window as unknown as PointerDragWindowLike) : null));
  const isDisabled = config.isDisabled ?? (() => false);

  let activeSession: ActiveSessionRecord | null = null;

  const cancel = (reason: PointerDragEndReason = 'manual'): void => {
    activeSession?.terminate(reason, null);
  };

  const start = (
    ev: PointerDragStartEvent,
    options: PointerDragSessionStartOptions = {},
  ): boolean => {
    if (isDisabled()) return false;
    const allowedButtons = options.allowedButtons ?? DEFAULT_ALLOWED_BUTTONS;
    if (!allowedButtons.includes(ev.button)) return false;

    const win = getWindow();
    if (!win) return false;

    // Abort any prior active session before starting a new one.
    activeSession?.terminate('replaced', null);

    const pointerId = ev.pointerId;
    const startX = ev.clientX;
    const startY = ev.clientY;
    const thresholdPx = options.thresholdPx ?? 0;
    const captureTarget = resolveCaptureTarget(options.captureTarget, ev.currentTarget);
    // Real browser pointerdown events and synthetic events with buttons > 0 (or omitted undefined
    // on mock objects) enforce ev.buttons === 0 teardown on pointermove. Legacy synthetic
    // `new PointerEvent('pointerdown')` calls that leave `buttons === 0` and `isTrusted === false`
    // are exempted so existing DOM event tests don't spuriously cancel on first move.
    const trackZeroButtons = ev.isTrusted === true || ev.buttons !== 0;

    let lastX = startX;
    let lastY = startY;
    let moved = false;
    let finished = false;

    const terminate = (
      reason: PointerDragEndReason,
      endEvent: PointerEvent | FocusEvent | null,
    ): void => {
      if (finished) return;
      finished = true;

      if (activeSession === record) {
        activeSession = null;
      }

      win.removeEventListener('pointermove', onPointerMove);
      win.removeEventListener('pointerup', onPointerUp);
      win.removeEventListener('pointercancel', onPointerCancel);
      win.removeEventListener('blur', onWindowBlur);
      win.removeEventListener('lostpointercapture', onLostPointerCapture);
      captureTarget?.removeEventListener?.('lostpointercapture', onLostPointerCapture);

      tryReleasePointerCapture(captureTarget, pointerId);

      const endInfo: PointerDragEndInfo = {
        reason,
        event: endEvent,
        pointerId,
        startX,
        startY,
        lastX,
        lastY,
        dx: lastX - startX,
        dy: lastY - startY,
        moved,
      };

      if (reason === 'pointerup') {
        options.onCommit?.(endInfo);
      } else {
        options.onCancel?.(endInfo);
      }
      options.onEnd?.(endInfo);
    };

    const onPointerMove = (rawEv: Event): void => {
      if (finished) return;
      const mv = rawEv as PointerEvent;
      if (mv.pointerId !== pointerId) return;

      if (trackZeroButtons && mv.buttons === 0) {
        terminate('buttons-released', mv);
        return;
      }

      lastX = mv.clientX;
      lastY = mv.clientY;
      const dx = mv.clientX - startX;
      const dy = mv.clientY - startY;

      let justStarted = false;
      if (!moved) {
        if (thresholdPx > 0 && Math.hypot(dx, dy) < thresholdPx) {
          return;
        }
        moved = true;
        justStarted = true;
      }

      const moveInfo: PointerDragMoveInfo = {
        event: mv,
        pointerId,
        startX,
        startY,
        clientX: mv.clientX,
        clientY: mv.clientY,
        dx,
        dy,
        moved,
      };

      if (justStarted) {
        options.onDragStart?.(moveInfo);
      }
      options.onMove?.(moveInfo);
    };

    const onPointerUp = (rawEv: Event): void => {
      if (finished) return;
      const up = rawEv as PointerEvent;
      if (up.pointerId !== pointerId) return;
      if (typeof up.clientX === 'number') lastX = up.clientX;
      if (typeof up.clientY === 'number') lastY = up.clientY;
      terminate('pointerup', up);
    };

    const onPointerCancel = (rawEv: Event): void => {
      if (finished) return;
      const cancelEv = rawEv as PointerEvent;
      if (cancelEv.pointerId !== pointerId) return;
      terminate('pointercancel', cancelEv);
    };

    const onLostPointerCapture = (rawEv: Event): void => {
      if (finished) return;
      const lostEv = rawEv as PointerEvent;
      if (typeof lostEv.pointerId === 'number' && lostEv.pointerId !== pointerId) return;
      terminate('lostpointercapture', lostEv);
    };

    const onWindowBlur = (rawEv: Event): void => {
      if (finished) return;
      terminate('blur', rawEv as FocusEvent);
    };

    const record: ActiveSessionRecord = {
      hasMoved: () => moved,
      terminate,
    };
    activeSession = record;

    trySetPointerCapture(captureTarget, pointerId);

    win.addEventListener('pointermove', onPointerMove, { passive: true });
    win.addEventListener('pointerup', onPointerUp);
    win.addEventListener('pointercancel', onPointerCancel);
    win.addEventListener('blur', onWindowBlur);
    win.addEventListener('lostpointercapture', onLostPointerCapture);
    captureTarget?.addEventListener?.('lostpointercapture', onLostPointerCapture);

    return true;
  };

  return {
    start,
    cancel,
    isActive: () => activeSession !== null,
    hasMoved: () => activeSession?.hasMoved() ?? false,
  };
}

/**
 * React hook that manages a single pointer drag, resize, or canvas-pan session with pointer
 * capture, pointerId filtering, zero-button and blur teardown, reactive `disabled` cancellation,
 * and automatic cleanup on unmount.
 */
export function usePointerDragSession(
  options: UsePointerDragSessionOptions = {},
): PointerDragSessionHandle {
  const disabled = Boolean(options.disabled);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const controllerRef = useRef<PointerDragSessionHandle | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createPointerDragSessionController({
      isDisabled: () => disabledRef.current,
    });
  }
  const controller = controllerRef.current;

  useIsomorphicLayoutEffect(() => {
    if (disabled) {
      controller.cancel('disabled');
    }
  }, [disabled, controller]);

  useEffect(() => {
    return () => {
      controller.cancel('unmount');
    };
  }, [controller]);

  return controller;
}
