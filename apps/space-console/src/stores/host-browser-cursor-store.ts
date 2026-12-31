import type { HostBrowserCursorMessage } from '../components/host-browser-helpers';

export const HOST_BROWSER_CURSOR_INACTIVITY_MS = 2200;

const MAX_PENDING_DISCRETE_EVENTS = 16;
const DISCRETE_CURSOR_ACTIONS = new Set(['click', 'mousePressed', 'scroll']);

type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

export interface HostBrowserCursorStoreOptions {
  inactivityTimeoutMs?: number;
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout?: (cb: () => void, ms: number) => TimerHandle;
  clearTimeout?: (id: TimerHandle) => void;
}

export interface HostBrowserCursorStore {
  publish: (msg: HostBrowserCursorMessage) => void;
  clear: () => void;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => HostBrowserCursorMessage | null;
  dispose: () => void;
}

function isDiscreteCursorAction(action: string | undefined): boolean {
  return typeof action === 'string' && DISCRETE_CURSOR_ACTIONS.has(action);
}

export function createHostBrowserCursorStore(
  options: HostBrowserCursorStoreOptions = {},
): HostBrowserCursorStore {
  const inactivityTimeoutMs =
    options.inactivityTimeoutMs ?? HOST_BROWSER_CURSOR_INACTIVITY_MS;

  const scheduleTimer =
    options.setTimeout ??
    ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const cancelTimer =
    options.clearTimeout ??
    ((id: TimerHandle) => {
      globalThis.clearTimeout(id);
    });

  const scheduleFrame =
    options.requestAnimationFrame ??
    ((cb: FrameRequestCallback): number => {
      if (typeof globalThis.requestAnimationFrame === 'function') {
        return globalThis.requestAnimationFrame(cb);
      }
      return Number(scheduleTimer(() => cb(Date.now()), 16));
    });

  const cancelFrame =
    options.cancelAnimationFrame ??
    ((id: number): void => {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
        return;
      }
      cancelTimer(id as unknown as TimerHandle);
    });

  let snapshot: HostBrowserCursorMessage | null = null;
  const listeners = new Set<() => void>();
  const pendingDiscrete: HostBrowserCursorMessage[] = [];
  let pendingMove: HostBrowserCursorMessage | null = null;
  let rafId: number | null = null;
  let inactivityTimerId: TimerHandle | null = null;

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const cancelPendingFrame = (): void => {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
  };

  const cancelInactivityTimer = (): void => {
    if (inactivityTimerId !== null) {
      cancelTimer(inactivityTimerId);
      inactivityTimerId = null;
    }
  };

  const scheduleFlush = (): void => {
    if (rafId !== null) return;
    rafId = scheduleFrame(() => {
      rafId = null;
      let next: HostBrowserCursorMessage | null = null;
      if (pendingDiscrete.length > 0) {
        next = pendingDiscrete.shift() ?? null;
      } else if (pendingMove !== null) {
        next = pendingMove;
        pendingMove = null;
      }
      if (!next) return;
      snapshot = next;
      notify();
      if (pendingDiscrete.length > 0 || pendingMove !== null) {
        scheduleFlush();
      }
    });
  };

  const clear = (): void => {
    cancelPendingFrame();
    cancelInactivityTimer();
    pendingDiscrete.length = 0;
    pendingMove = null;
    if (snapshot !== null) {
      snapshot = null;
      notify();
    }
  };

  const publish = (msg: HostBrowserCursorMessage): void => {
    cancelInactivityTimer();
    inactivityTimerId = scheduleTimer(() => {
      inactivityTimerId = null;
      cancelPendingFrame();
      pendingDiscrete.length = 0;
      pendingMove = null;
      if (snapshot !== null) {
        snapshot = null;
        notify();
      }
    }, inactivityTimeoutMs);

    if (isDiscreteCursorAction(msg.action)) {
      if (pendingDiscrete.length >= MAX_PENDING_DISCRETE_EVENTS) {
        pendingDiscrete.shift();
      }
      pendingDiscrete.push(msg);
      pendingMove = null;
    } else {
      pendingMove = msg;
    }

    scheduleFlush();
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = (): HostBrowserCursorMessage | null => snapshot;

  const dispose = (): void => {
    clear();
    listeners.clear();
  };

  return {
    publish,
    clear,
    subscribe,
    getSnapshot,
    dispose,
  };
}

export const hostBrowserCursorStore = createHostBrowserCursorStore();

export function publishHostBrowserCursor(msg: HostBrowserCursorMessage): void {
  hostBrowserCursorStore.publish(msg);
}

export function clearHostBrowserCursor(): void {
  hostBrowserCursorStore.clear();
}
