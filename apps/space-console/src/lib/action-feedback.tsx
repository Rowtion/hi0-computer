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
  notifyWarning: (title: string, body?: string, durationMs?: number) => string;
}

const DEFAULT_TOAST_DURATION_MS = 5500;

let fallbackToastSeq = 0;

function createToastId(prefix = 'toast'): string {
  fallbackToastSeq += 1;
  return `${prefix}-${Date.now()}-${fallbackToastSeq}`;
}

const DEFAULT_CONTEXT: ActionFeedbackContextValue = {
  toasts: [],
  pushToast: (toast) => toast.id ?? createToastId(),
  dismissToast: () => undefined,
  notifyWarning: () => createToastId('warn'),
};

const ActionFeedbackContext = createContext<ActionFeedbackContextValue>(DEFAULT_CONTEXT);

export function ActionFeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<DesktopToastPayload[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const clearTimer = useCallback((id: string) => {
    const existing = timersRef.current.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      timersRef.current.delete(id);
    }
  }, []);

  const dismissToast = useCallback(
    (id: string) => {
      clearTimer(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearTimer],
  );

  const pushToast = useCallback(
    (toast: DesktopToastInput, durationMs = DEFAULT_TOAST_DURATION_MS): string => {
      const id = toast.id ?? createToastId();
      const entry: DesktopToastPayload = {
        ...toast,
        id,
        createdAt: toast.createdAt ?? new Date().toISOString(),
      };
      clearTimer(id);
      setToasts((prev) => {
        const filtered = prev.filter((item) => item.id !== id);
        return [...filtered.slice(-2), entry];
      });
      if (durationMs > 0) {
        const timer = setTimeout(() => {
          timersRef.current.delete(id);
          setToasts((prev) => prev.filter((item) => item.id !== id));
        }, durationMs);
        timersRef.current.set(id, timer);
      }
      return id;
    },
    [clearTimer],
  );

  const notifyWarning = useCallback(
    (title: string, body?: string, durationMs = DEFAULT_TOAST_DURATION_MS): string =>
      pushToast({ title, body, tone: 'warning' }, durationMs),
    [pushToast],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const value = useMemo<ActionFeedbackContextValue>(
    () => ({
      toasts,
      pushToast,
      dismissToast,
      notifyWarning,
    }),
    [toasts, pushToast, dismissToast, notifyWarning],
  );

  return (
    <ActionFeedbackContext.Provider value={value}>{children}</ActionFeedbackContext.Provider>
  );
}

export function useActionFeedback(): ActionFeedbackContextValue {
  return useContext(ActionFeedbackContext);
}
