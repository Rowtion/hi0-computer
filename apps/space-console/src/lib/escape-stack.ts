import { useEffect, useRef } from 'react';

/**
 * Numeric priorities matching the visual `z-index` bands of desktop overlays
 * in `apps/space-console/src`. Higher values dismiss first on Escape.
 */
export const ESCAPE_LAYER_PRIORITY = {
  SYSTEM_CONTEXT_MENU: 6100,
  ONBOARDING: 6000,
  DIALOG_MODAL: 5000,
  LAUNCHER: 4500,
  SETTINGS_CONFIRM: 4460,
  SETTINGS_MODAL: 4450,
  AGENT_ACTIVITY_DRAWER: 4380,
  QUICK_LOOK: 4320,
  ACTIVITY: 4285,
  VOICE_BOOTSTRAP: 4265,
  SPIRIT_ORB_DOCK: 4260,
  ARTIFACT_INSPECTOR: 4248,
  ARTIFACT_WORKBENCH: 4245,
  BROWSER_CONTEXT_MENU: 4240,
  ARTIFACTS_LIBRARY: 4235,
  COMPANION_DRAWER: 4230,
  DELIVERABLE_MENU: 4220,
  DELIVERABLE_FOCUS: 4210,
  WIDGET_SLOT_PICKER: 4200,
  BROWSER_WINDOW: 4100,
} as const;

/**
 * Returned from an Escape layer handler when the layer is not the active topmost
 * window and wants the stack to continue checking the next lower-priority layer.
 * (Distinct from returning `false`, which yields the event to inner DOM controls
 * without falling through to background layers.)
 */
export const ESCAPE_PASS_THROUGH = 'pass' as const;
type EscapeDismissResult = boolean | typeof ESCAPE_PASS_THROUGH | void;

/**
 * Whether the Companion Drawer should consume an Escape keypress.
 * - Focus inside `[data-companion-drawer="true"]`: drawer handles Escape.
 * - Neutral focus (`null`, `document.body`, `document.documentElement`): drawer handles Escape
 *   (higher-priority foreground overlays have already been evaluated first by the Escape stack).
 * - Focus inside another interactive surface (such as a `SystemWindow`, browser window, or guest
 *   app): returns `false` so the drawer yields with `ESCAPE_PASS_THROUGH`.
 */
export function canCompanionDrawerHandleEscape(): boolean {
  if (typeof document === 'undefined') return true;
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) {
    return true;
  }
  return Boolean(
    (active as { closest?: (selector: string) => unknown }).closest?.(
      '[data-companion-drawer="true"]',
    ),
  );
}

export interface EscapeStack {
  register: (priority: number, onDismiss: (ev: KeyboardEvent) => EscapeDismissResult) => () => void;
  hasHigherLayer: (priority: number) => boolean;
  dispatch: (ev?: KeyboardEvent) => boolean;
  size: () => number;
}

interface EscapeLayerEntry {
  id: number;
  priority: number;
  seq: number;
  onDismiss: (ev: KeyboardEvent) => EscapeDismissResult;
}

function createSyntheticEscapeEvent(): KeyboardEvent {
  if (typeof KeyboardEvent === 'function') {
    return new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  }
  let prevented = false;
  return {
    type: 'keydown',
    key: 'Escape',
    isComposing: false,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    target: null,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
    stopImmediatePropagation() {},
  } as unknown as KeyboardEvent;
}

/**
 * Creates a priority-ordered Escape dismissal coordinator attached to a single
 * capture-phase `keydown` listener on `target` (defaults to `window` in browsers).
 *
 * - Ignores Escape events already handled (`ev.defaultPrevented`) or during IME composition.
 * - Invokes only the highest-priority active layer (breaking ties by most recently registered).
 * - If the top layer returns `false`, yields without consuming the event so inner editable
 *   controls or local popovers can handle Escape instead.
 * - Otherwise calls `ev.preventDefault()` and `ev.stopImmediatePropagation()`.
 */
export function createEscapeStack(
  target: EventTarget | null = typeof window !== 'undefined' ? window : null,
): EscapeStack {
  const layers = new Map<number, EscapeLayerEntry>();
  let nextId = 0;
  let nextSeq = 0;
  let attached = false;

  const dispatch = (ev: KeyboardEvent = createSyntheticEscapeEvent()): boolean => {
    if (
      ev.key !== 'Escape' ||
      ev.defaultPrevented ||
      ev.isComposing ||
      ev.shiftKey ||
      ev.ctrlKey ||
      ev.altKey ||
      ev.metaKey
    ) {
      return false;
    }

    if (typeof document !== 'undefined') {
      const activeEl = document.activeElement as { closest?: (sel: string) => unknown } | null;
      const targetEl = ev.target as { closest?: (sel: string) => unknown } | null;
      if (
        targetEl?.closest?.('[data-keyboard-captured="true"]') ||
        activeEl?.closest?.('[data-keyboard-captured="true"]')
      ) {
        return false;
      }
    }

    const ordered = Array.from(layers.values()).sort((a, b) =>
      b.priority !== a.priority ? b.priority - a.priority : b.seq - a.seq,
    );
    if (ordered.length === 0) return false;

    for (const candidate of ordered) {
      if (typeof document !== 'undefined') {
        const isRegisteredMenuLayer =
          candidate.priority === ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU ||
          candidate.priority === ESCAPE_LAYER_PRIORITY.BROWSER_CONTEXT_MENU ||
          candidate.priority === ESCAPE_LAYER_PRIORITY.DELIVERABLE_MENU ||
          candidate.priority === ESCAPE_LAYER_PRIORITY.WIDGET_SLOT_PICKER;
        if (
          !isRegisteredMenuLayer &&
          candidate.priority < 6100 &&
          document.querySelector(
            '[data-radix-popper-content-wrapper] [role="menu"], [data-radix-popper-content-wrapper] [role="listbox"]',
          )
        ) {
          return false;
        }
        if (
          candidate.priority < ESCAPE_LAYER_PRIORITY.DIALOG_MODAL &&
          document.querySelector(
            '[role="dialog"]:not(.hi0-macset-shell):not(.hi0-macset__confirm-modal):not(.hi0-ql-backdrop):not(.hi0-stmp__popover):not(.hi0-os-ob-dialog):not(.hi0-artlib-backdrop):not(.hi0-art-workbench-backdrop):not(.hi0-art-drawer), [role="alertdialog"]:not(.hi0-macset__confirm-modal)',
          )
        ) {
          return false;
        }
      }

      const handled = candidate.onDismiss(ev);
      if (handled === ESCAPE_PASS_THROUGH) continue;
      if (handled === false) return false;
      ev.preventDefault();
      ev.stopImmediatePropagation?.();
      return true;
    }

    return false;
  };

  const handleKeyDown = (event: Event) => {
    dispatch(event as KeyboardEvent);
  };

  const attachIfNeeded = () => {
    if (attached || !target || layers.size === 0) return;
    target.addEventListener('keydown', handleKeyDown, true);
    attached = true;
  };

  const detachIfEmpty = () => {
    if (!attached || !target || layers.size > 0) return;
    target.removeEventListener('keydown', handleKeyDown, true);
    attached = false;
  };

  return {
    register(priority: number, onDismiss: (ev: KeyboardEvent) => EscapeDismissResult) {
      const id = ++nextId;
      const seq = ++nextSeq;
      layers.set(id, { id, priority, seq, onDismiss });
      attachIfNeeded();

      return () => {
        if (layers.delete(id)) {
          detachIfEmpty();
        }
      };
    },
    hasHigherLayer(priority: number) {
      for (const entry of layers.values()) {
        if (entry.priority > priority) return true;
      }
      return false;
    },
    dispatch,
    size() {
      return layers.size;
    },
  };
}

const defaultEscapeStack = createEscapeStack();

/**
 * Programmatically dispatches an Escape dismissal through the shared stack,
 * applying the same priority ordering and Radix popper/dialog guards as
 * host `keydown` events (e.g. for Escape forwarded from embedded iframes).
 */
export function dispatchEscape(ev?: KeyboardEvent): boolean {
  return defaultEscapeStack.dispatch(ev);
}

/**
 * Returns true if any currently active Escape layer has a strictly higher
 * priority than `priority`, allowing Radix Dialogs to yield Escape to the
 * top-most non-Radix or higher-priority overlay managed by `escape-stack`.
 */
export function hasHigherEscapeLayer(priority: number): boolean {
  return defaultEscapeStack.hasHigherLayer(priority);
}

/**
 * Registers an active desktop overlay layer with the shared Escape coordinator.
 * Updating `onDismiss` does not re-register the layer or alter tie-breaking order.
 */
export function useEscapeLayer(
  active: boolean,
  priority: number,
  onDismiss: (ev: KeyboardEvent) => EscapeDismissResult,
): void {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!active) return;
    return defaultEscapeStack.register(priority, (ev) => onDismissRef.current(ev));
  }, [active, priority]);
}
