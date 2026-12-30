import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export interface DesktopToastPayload {
  id: string;
  title: string;
  body?: string;
  tone: 'info' | 'success' | 'warning';
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  createdAt?: string;
}

export type DesktopToastInput = Omit<DesktopToastPayload, 'id' | 'createdAt'> & {
  id?: string;
  createdAt?: string;
};

interface ActionFeedbackContextValue {
  toasts: readonly DesktopToastPayload[];
  pushToast: (toast: DesktopToastInput, durationMs?: number) => string;
  dismissToast: (id: string) => void;
  clearToasts: () => void;
  notifyWarning: (title: string, body?: string, durationMs?: number) => string;
  setTrayPaused: (paused: boolean) => void;
}

const DEFAULT_TOAST_DURATION_MS = 5500;
const MIN_RESUMED_TOAST_DURATION_MS = 1800;

let fallbackToastSeq = 0;

function createToastId(prefix = 'toast'): string {
  fallbackToastSeq += 1;
  return `${prefix}-${Date.now()}-${fallbackToastSeq}`;
}

const DEFAULT_CONTEXT: ActionFeedbackContextValue = {
  toasts: [],
  pushToast: (toast) => toast.id ?? createToastId(),
  dismissToast: () => undefined,
  clearToasts: () => undefined,
  notifyWarning: () => createToastId('warn'),
  setTrayPaused: () => undefined,
};

const ActionFeedbackContext = createContext<ActionFeedbackContextValue>(DEFAULT_CONTEXT);

interface ToastScheduleEntry {
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAtMs: number;
}

export function ActionFeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<DesktopToastPayload[]>([]);
  const schedulesRef = useRef<Map<string, ToastScheduleEntry>>(new Map());
  const dismissCallbacksRef = useRef<Map<string, () => void>>(new Map());
  const activeIdsRef = useRef<string[]>([]);
  const pausedRef = useRef(false);

  const clearTimer = useCallback((id: string) => {
    const existing = schedulesRef.current.get(id);
    if (existing !== undefined) {
      if (existing.timer !== null) {
        clearTimeout(existing.timer);
      }
      schedulesRef.current.delete(id);
    }
  }, []);

  const invokeOnDismiss = useCallback((id: string) => {
    const cb = dismissCallbacksRef.current.get(id);
    if (cb) {
      dismissCallbacksRef.current.delete(id);
      cb();
    }
  }, []);

  const scheduleExpiry = useCallback(
    (id: string, delayMs: number) => {
      const existing = schedulesRef.current.get(id);
      if (existing?.timer !== null && existing?.timer !== undefined) {
        clearTimeout(existing.timer);
      }
      if (pausedRef.current) {
        schedulesRef.current.set(id, {
          timer: null,
          remainingMs: delayMs,
          startedAtMs: Date.now(),
        });
        return;
      }
      const timer = setTimeout(() => {
        schedulesRef.current.delete(id);
        activeIdsRef.current = activeIdsRef.current.filter((itemId) => itemId !== id);
        invokeOnDismiss(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, delayMs);
      schedulesRef.current.set(id, {
        timer,
        remainingMs: delayMs,
        startedAtMs: Date.now(),
      });
    },
    [invokeOnDismiss],
  );

  const setTrayPaused = useCallback(
    (paused: boolean) => {
      if (pausedRef.current === paused) return;
      pausedRef.current = paused;
      const now = Date.now();
      if (paused) {
        for (const [id, entry] of schedulesRef.current.entries()) {
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
          }
          const elapsed = Math.max(0, now - entry.startedAtMs);
          schedulesRef.current.set(id, {
            timer: null,
            remainingMs: Math.max(MIN_RESUMED_TOAST_DURATION_MS, entry.remainingMs - elapsed),
            startedAtMs: now,
          });
        }
      } else {
        for (const [id, entry] of Array.from(schedulesRef.current.entries())) {
          scheduleExpiry(id, Math.max(MIN_RESUMED_TOAST_DURATION_MS, entry.remainingMs));
        }
      }
    },
    [scheduleExpiry],
  );

  const dismissToast = useCallback(
    (id: string) => {
      clearTimer(id);
      activeIdsRef.current = activeIdsRef.current.filter((itemId) => itemId !== id);
      invokeOnDismiss(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearTimer, invokeOnDismiss],
  );

  const clearToasts = useCallback(() => {
    for (const entry of schedulesRef.current.values()) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
    }
    schedulesRef.current.clear();
    setToasts([]);
  }, []);

  const pushToast = useCallback(
    (toast: DesktopToastInput, durationMs = DEFAULT_TOAST_DURATION_MS): string => {
      const id = toast.id ?? createToastId();
      const entry: DesktopToastPayload = {
        ...toast,
        id,
        createdAt: toast.createdAt ?? new Date().toISOString(),
      };
      clearTimer(id);
      invokeOnDismiss(id);
      if (toast.onDismiss) {
        dismissCallbacksRef.current.set(id, toast.onDismiss);
      }
      const filteredIds = activeIdsRef.current.filter((itemId) => itemId !== id);
      const evictedIds = filteredIds.length > 2 ? filteredIds.slice(0, filteredIds.length - 2) : [];
      for (const evictedId of evictedIds) {
        clearTimer(evictedId);
        invokeOnDismiss(evictedId);
      }
      activeIdsRef.current = [...filteredIds.slice(-2), id];
      setToasts((prev) => {
        const filtered = prev.filter((item) => item.id !== id);
        return [...filtered.slice(-2), entry];
      });
      if (durationMs > 0) {
        scheduleExpiry(id, durationMs);
      }
      return id;
    },
    [clearTimer, invokeOnDismiss, scheduleExpiry],
  );

  const notifyWarning = useCallback(
    (title: string, body?: string, durationMs = DEFAULT_TOAST_DURATION_MS): string =>
      pushToast({ title, body, tone: 'warning' }, durationMs),
    [pushToast],
  );

  useEffect(() => {
    const schedules = schedulesRef.current;
    const dismissCallbacks = dismissCallbacksRef.current;
    return () => {
      for (const entry of schedules.values()) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
        }
      }
      schedules.clear();
      for (const cb of dismissCallbacks.values()) {
        cb();
      }
      dismissCallbacks.clear();
      activeIdsRef.current = [];
    };
  }, []);

  const value = useMemo<ActionFeedbackContextValue>(
    () => ({
      toasts,
      pushToast,
      dismissToast,
      clearToasts,
      notifyWarning,
      setTrayPaused,
    }),
    [toasts, pushToast, dismissToast, clearToasts, notifyWarning, setTrayPaused],
  );

  return (
    <ActionFeedbackContext.Provider value={value}>{children}</ActionFeedbackContext.Provider>
  );
}

export function useActionFeedback(): ActionFeedbackContextValue {
  return useContext(ActionFeedbackContext);
}
