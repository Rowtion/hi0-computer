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
  pauseToast: (id: string, reason?: string) => void;
  resumeToast: (id: string, reason?: string) => void;
  notifyWarning: (title: string, body?: string, durationMs?: number) => string;
}

const DEFAULT_TOAST_DURATION_MS = 5500;
const MIN_RESUMED_TOAST_DURATION_MS = 1500;
const MAX_VISIBLE_TOASTS = 3;
const DEFAULT_PAUSE_REASON = 'interaction';
const VISIBILITY_PAUSE_REASON = 'visibility';

interface ToastTimerEntry {
  timeoutId: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number | null;
  pauseReasons: Set<string>;
}

interface ToastTimerControllerOptions {
  onExpire: (id: string) => void;
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
  minResumedMs?: number;
}

export function resolveToastDurationMs(
  tone: DesktopToastPayload['tone'],
  durationMs?: number,
): number {
  if (durationMs !== undefined) {
    return durationMs;
  }
  return tone === 'warning' ? 0 : DEFAULT_TOAST_DURATION_MS;
}

export function appendToastWithCap(
  prev: readonly DesktopToastPayload[],
  entry: DesktopToastPayload,
  maxToasts = MAX_VISIBLE_TOASTS,
): { next: DesktopToastPayload[]; evictedIds: string[] } {
  const filtered = prev.filter((item) => item.id !== entry.id);
  const keepCount = Math.max(0, maxToasts - 1);
  const overflowCount = Math.max(0, filtered.length - keepCount);
  const evictedIds = filtered.slice(0, overflowCount).map((item) => item.id);
  const next = [...filtered.slice(overflowCount), entry];
  return { next, evictedIds };
}

export function createToastTimerController({
  onExpire,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  now = Date.now,
  minResumedMs = MIN_RESUMED_TOAST_DURATION_MS,
}: ToastTimerControllerOptions) {
  const entries = new Map<string, ToastTimerEntry>();

  const startEntry = (id: string, entry: ToastTimerEntry) => {
    entry.startedAt = now();
    entry.timeoutId = setTimeoutFn(() => {
      entries.delete(id);
      onExpire(id);
    }, entry.remainingMs);
  };

  const clear = (id: string) => {
    const existing = entries.get(id);
    if (!existing) return;
    if (existing.timeoutId !== null) {
      clearTimeoutFn(existing.timeoutId);
    }
    entries.delete(id);
  };

  const schedule = (
    id: string,
    durationMs: number,
    initialPauseReasons?: Iterable<string>,
  ) => {
    clear(id);
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      return;
    }
    const pauseReasons = new Set<string>(initialPauseReasons ?? []);
    const entry: ToastTimerEntry = {
      timeoutId: null,
      remainingMs: durationMs,
      startedAt: null,
      pauseReasons,
    };
    entries.set(id, entry);
    if (pauseReasons.size === 0) {
      startEntry(id, entry);
    }
  };

  const pause = (id: string, reason = DEFAULT_PAUSE_REASON) => {
    const entry = entries.get(id);
    if (!entry) return;
    if (entry.timeoutId !== null) {
      clearTimeoutFn(entry.timeoutId);
      entry.timeoutId = null;
      if (entry.startedAt !== null) {
        const elapsed = Math.max(0, now() - entry.startedAt);
        entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
        entry.startedAt = null;
      }
    }
    entry.pauseReasons.add(reason);
  };

  const resume = (id: string, reason = DEFAULT_PAUSE_REASON) => {
    const entry = entries.get(id);
    if (!entry) return;
    entry.pauseReasons.delete(reason);
    if (entry.pauseReasons.size > 0 || entry.timeoutId !== null) {
      return;
    }
    entry.remainingMs = Math.max(entry.remainingMs, minResumedMs);
    startEntry(id, entry);
  };

  const pauseAll = (reason: string) => {
    for (const id of entries.keys()) {
      pause(id, reason);
    }
  };

  const resumeAll = (reason: string) => {
    for (const id of entries.keys()) {
      resume(id, reason);
    }
  };

  const clearAll = () => {
    for (const entry of entries.values()) {
      if (entry.timeoutId !== null) {
        clearTimeoutFn(entry.timeoutId);
      }
    }
    entries.clear();
  };

  const getEntry = (id: string): Readonly<ToastTimerEntry> | undefined => entries.get(id);
  const size = () => entries.size;

  return {
    schedule,
    pause,
    resume,
    pauseAll,
    resumeAll,
    clear,
    clearAll,
    getEntry,
    size,
  };
}

let fallbackToastSeq = 0;

function createToastId(prefix = 'toast'): string {
  fallbackToastSeq += 1;
  return `${prefix}-${Date.now()}-${fallbackToastSeq}`;
}

const DEFAULT_CONTEXT: ActionFeedbackContextValue = {
  toasts: [],
  pushToast: (toast) => toast.id ?? createToastId(),
  dismissToast: () => undefined,
  pauseToast: () => undefined,
  resumeToast: () => undefined,
  notifyWarning: () => createToastId('warn'),
};

const ActionFeedbackContext = createContext<ActionFeedbackContextValue>(DEFAULT_CONTEXT);

export function ActionFeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<DesktopToastPayload[]>([]);
  const timerControllerRef = useRef<ReturnType<typeof createToastTimerController> | null>(null);
  if (timerControllerRef.current === null) {
    timerControllerRef.current = createToastTimerController({
      onExpire: (id) => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      },
    });
  }

  const dismissToast = useCallback((id: string) => {
    timerControllerRef.current?.clear(id);
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pauseToast = useCallback((id: string, reason = DEFAULT_PAUSE_REASON) => {
    timerControllerRef.current?.pause(id, reason);
  }, []);

  const resumeToast = useCallback((id: string, reason = DEFAULT_PAUSE_REASON) => {
    timerControllerRef.current?.resume(id, reason);
  }, []);

  const pushToast = useCallback((toast: DesktopToastInput, durationMs?: number): string => {
    const id = toast.id ?? createToastId();
    const entry: DesktopToastPayload = {
      ...toast,
      id,
      createdAt: toast.createdAt ?? new Date().toISOString(),
    };
    const controller = timerControllerRef.current;
    controller?.clear(id);
    setToasts((prev) => {
      const { next, evictedIds } = appendToastWithCap(prev, entry);
      for (const evictedId of evictedIds) {
        controller?.clear(evictedId);
      }
      return next;
    });
    const resolvedDurationMs = resolveToastDurationMs(toast.tone, durationMs);
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    controller?.schedule(
      id,
      resolvedDurationMs,
      isHidden ? [VISIBILITY_PAUSE_REASON] : undefined,
    );
    return id;
  }, []);

  const notifyWarning = useCallback(
    (title: string, body?: string, durationMs = 0): string =>
      pushToast({ title, body, tone: 'warning' }, durationMs),
    [pushToast],
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        timerControllerRef.current?.pauseAll(VISIBILITY_PAUSE_REASON);
      } else {
        timerControllerRef.current?.resumeAll(VISIBILITY_PAUSE_REASON);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  useEffect(() => {
    const controller = timerControllerRef.current;
    return () => {
      controller?.clearAll();
    };
  }, []);

  const value = useMemo<ActionFeedbackContextValue>(
    () => ({
      toasts,
      pushToast,
      dismissToast,
      pauseToast,
      resumeToast,
      notifyWarning,
    }),
    [toasts, pushToast, dismissToast, pauseToast, resumeToast, notifyWarning],
  );

  return (
    <ActionFeedbackContext.Provider value={value}>{children}</ActionFeedbackContext.Provider>
  );
}

export function useActionFeedback(): ActionFeedbackContextValue {
  return useContext(ActionFeedbackContext);
}
