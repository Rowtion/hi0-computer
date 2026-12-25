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

export type AnnouncePoliteness = 'polite' | 'assertive';

export interface AnnounceOptions {
  politeness?: AnnouncePoliteness;
  dedupeKey?: string;
  throttleMs?: number;
}

export interface LiveAnnouncerContextValue {
  announce: (message: string, options?: AnnounceOptions) => boolean;
}

export interface LiveAnnouncerControllerOptions {
  onChange: (politeness: AnnouncePoliteness, message: string) => void;
  now?: () => number;
  scheduleFrame?: (callback: () => void) => number;
  cancelFrame?: (handle: number) => void;
}

export interface LiveAnnouncerController {
  announce: (message: string, options?: AnnounceOptions) => boolean;
  dispose: () => void;
}

interface ChannelState {
  currentMessage: string;
  pendingFrame: number | null;
}

function defaultScheduleFrame(callback: () => void): number {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    return window.requestAnimationFrame(() => callback());
  }
  return setTimeout(callback, 16) as unknown as number;
}

function defaultCancelFrame(handle: number): void {
  if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(handle);
    return;
  }
  clearTimeout(handle);
}

export function createLiveAnnouncerController(
  options: LiveAnnouncerControllerOptions,
): LiveAnnouncerController {
  const {
    onChange,
    now = () => Date.now(),
    scheduleFrame = defaultScheduleFrame,
    cancelFrame = defaultCancelFrame,
  } = options;

  const channels: Record<AnnouncePoliteness, ChannelState> = {
    polite: { currentMessage: '', pendingFrame: null },
    assertive: { currentMessage: '', pendingFrame: null },
  };
  const lastAnnouncedAt = new Map<string, number>();

  const announce = (rawMessage: string, announceOptions?: AnnounceOptions): boolean => {
    const message = rawMessage.trim();
    if (!message) return false;

    const politeness: AnnouncePoliteness = announceOptions?.politeness ?? 'polite';
    const throttleMs = announceOptions?.throttleMs ?? 0;
    const throttleKey = announceOptions?.dedupeKey ?? `${politeness}:${message}`;

    if (throttleMs > 0) {
      const currentTime = now();
      const prevTime = lastAnnouncedAt.get(throttleKey);
      if (prevTime !== undefined && currentTime - prevTime < throttleMs) {
        return false;
      }
      lastAnnouncedAt.set(throttleKey, currentTime);
    } else if (announceOptions?.dedupeKey) {
      lastAnnouncedAt.set(throttleKey, now());
    }

    const channel = channels[politeness];
    if (channel.pendingFrame !== null) {
      cancelFrame(channel.pendingFrame);
      channel.pendingFrame = null;
    }

    if (channel.currentMessage === message) {
      channel.currentMessage = '';
      onChange(politeness, '');
      channel.pendingFrame = scheduleFrame(() => {
        channel.pendingFrame = null;
        channel.currentMessage = message;
        onChange(politeness, message);
      });
      return true;
    }

    channel.currentMessage = message;
    onChange(politeness, message);
    return true;
  };

  const dispose = (): void => {
    for (const politeness of ['polite', 'assertive'] as const) {
      const channel = channels[politeness];
      if (channel.pendingFrame !== null) {
        cancelFrame(channel.pendingFrame);
        channel.pendingFrame = null;
      }
    }
  };

  return { announce, dispose };
}

const NOOP_ANNOUNCER: LiveAnnouncerContextValue = {
  announce: () => false,
};

const LiveAnnouncerContext = createContext<LiveAnnouncerContextValue>(NOOP_ANNOUNCER);

export interface LiveAnnouncerProviderProps {
  children: ReactNode;
}

export function LiveAnnouncerProvider({ children }: LiveAnnouncerProviderProps) {
  const [politeMessage, setPoliteMessage] = useState('');
  const [assertiveMessage, setAssertiveMessage] = useState('');

  const controllerRef = useRef<LiveAnnouncerController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createLiveAnnouncerController({
      onChange: (politeness, message) => {
        if (politeness === 'assertive') {
          setAssertiveMessage(message);
        } else {
          setPoliteMessage(message);
        }
      },
    });
  }

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.dispose();
    };
  }, []);

  const announce = useCallback((message: string, options?: AnnounceOptions): boolean => {
    return controllerRef.current?.announce(message, options) ?? false;
  }, []);

  const value = useMemo<LiveAnnouncerContextValue>(() => ({ announce }), [announce]);

  return (
    <LiveAnnouncerContext.Provider value={value}>
      {children}
      <div
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-live-announcer="polite"
      >
        {politeMessage}
      </div>
      <div
        className="sr-only"
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        data-live-announcer="assertive"
      >
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext.Provider>
  );
}

export function useLiveAnnouncer(): LiveAnnouncerContextValue {
  return useContext(LiveAnnouncerContext);
}
