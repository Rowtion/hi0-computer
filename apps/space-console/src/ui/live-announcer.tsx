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

interface MilestoneAnnounceOptions extends AnnounceOptions {
  /** Independent state group within a milestone announcer instance (defaults to 'default'). */
  group?: string;
  /** Trailing debounce in milliseconds for rapid manual transitions (e.g. stepping frames). */
  debounceMs?: number;
}

interface MilestoneAnnouncerOptions {
  scheduleTimer?: (callback: () => void, delayMs: number) => number;
  cancelTimer?: (handle: number) => void;
}

interface MilestoneAnnouncer {
  /**
   * Announces `message` only when `transitionKey` changes for the given `group`.
   * Pass `null`/`undefined`/`''` to reset that group without announcing.
   */
  announceTransition: (
    transitionKey: string | null | undefined,
    message: string,
    options?: MilestoneAnnounceOptions,
  ) => boolean;
  /**
   * Resets tracked transition state for `group` (or all groups if omitted)
   * and cancels any pending debounced announcements.
   */
  reset: (group?: string) => void;
  /** Cancels pending debounced timers without resetting state. */
  dispose: () => void;
}

function defaultScheduleTimer(callback: () => void, delayMs: number): number {
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    return window.setTimeout(callback, delayMs);
  }
  return setTimeout(callback, delayMs) as unknown as number;
}

function defaultCancelTimer(handle: number): void {
  if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
    window.clearTimeout(handle);
    return;
  }
  clearTimeout(handle);
}

/**
 * Maps a continuously ticking elapsed duration in seconds to the highest reached
 * coarse milestone (e.g. [15, 30, 60]), or `null` before the first milestone.
 */
export function resolveElapsedMilestone(
  elapsedSec: number,
  milestones: readonly number[],
): number | null {
  if (!Number.isFinite(elapsedSec) || elapsedSec < 0 || milestones.length === 0) {
    return null;
  }
  let matched: number | null = null;
  for (const milestone of milestones) {
    if (elapsedSec >= milestone && (matched === null || milestone > matched)) {
      matched = milestone;
    }
  }
  return matched;
}

export function createMilestoneAnnouncer(
  announce: (message: string, options?: AnnounceOptions) => boolean,
  options?: MilestoneAnnouncerOptions,
): MilestoneAnnouncer {
  const scheduleTimer = options?.scheduleTimer ?? defaultScheduleTimer;
  const cancelTimer = options?.cancelTimer ?? defaultCancelTimer;

  const lastKeyByGroup = new Map<string, string>();
  const pendingTimerByGroup = new Map<string, number>();

  const clearPendingTimer = (group: string): void => {
    const handle = pendingTimerByGroup.get(group);
    if (handle !== undefined) {
      cancelTimer(handle);
      pendingTimerByGroup.delete(group);
    }
  };

  const announceTransition = (
    transitionKey: string | null | undefined,
    rawMessage: string,
    announceOptions?: MilestoneAnnounceOptions,
  ): boolean => {
    const group = announceOptions?.group ?? 'default';
    if (!transitionKey) {
      clearPendingTimer(group);
      lastKeyByGroup.delete(group);
      return false;
    }

    if (lastKeyByGroup.get(group) === transitionKey) {
      return false;
    }

    const message = rawMessage.trim();
    if (!message) {
      return false;
    }

    lastKeyByGroup.set(group, transitionKey);
    clearPendingTimer(group);

    const forwardedOptions: AnnounceOptions = {
      politeness: announceOptions?.politeness,
      dedupeKey: announceOptions?.dedupeKey ?? `${group}:${transitionKey}`,
      throttleMs: announceOptions?.throttleMs,
    };

    const debounceMs = announceOptions?.debounceMs ?? 0;
    if (debounceMs > 0) {
      const handle = scheduleTimer(() => {
        pendingTimerByGroup.delete(group);
        announce(message, forwardedOptions);
      }, debounceMs);
      pendingTimerByGroup.set(group, handle);
      return true;
    }

    return announce(message, forwardedOptions);
  };

  const reset = (group?: string): void => {
    if (group !== undefined) {
      clearPendingTimer(group);
      lastKeyByGroup.delete(group);
      return;
    }
    for (const handle of pendingTimerByGroup.values()) {
      cancelTimer(handle);
    }
    pendingTimerByGroup.clear();
    lastKeyByGroup.clear();
  };

  const dispose = (): void => {
    for (const handle of pendingTimerByGroup.values()) {
      cancelTimer(handle);
    }
    pendingTimerByGroup.clear();
  };

  return { announceTransition, reset, dispose };
}

export function useMilestoneAnnouncer(): MilestoneAnnouncer {
  const { announce } = useLiveAnnouncer();
  const announceRef = useRef(announce);
  announceRef.current = announce;

  const controllerRef = useRef<MilestoneAnnouncer | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createMilestoneAnnouncer((message, options) =>
      announceRef.current(message, options),
    );
  }

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.dispose();
    };
  }, []);

  return controllerRef.current;
}
