export type TimedRaceOutcome<T> =
  | { status: 'resolved'; value: T }
  | { status: 'timed_out' }
  | { status: 'rejected'; error: unknown };

export interface RaceWithTimeoutOptions {
  /** Optional diagnostic callback invoked if the operation rejects after the timeout has already elapsed. */
  onLateRejection?: (error: unknown) => void;
}

/**
 * Races an async operation against a bounded timer:
 * - Always clears the timer handle in a `finally` block on settlement so idle timers
 *   never leak memory or hold the Node event loop open.
 * - Attaches a rejection handler synchronously so rejections that arrive after timeout
 *   never surface as unhandled promise rejections.
 */
export async function raceWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  options?: RaceWithTimeoutOptions,
): Promise<TimedRaceOutcome<T>> {
  const safeTimeoutMs = Math.max(1, Math.floor(timeoutMs));
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const guardedOperation = operation.then(
    (value): TimedRaceOutcome<T> => ({ status: 'resolved', value }),
    (error: unknown): TimedRaceOutcome<T> => {
      if (timedOut) {
        try {
          options?.onLateRejection?.(error);
        } catch {
          // Never allow diagnostic hooks to emit an unhandled rejection
        }
        return { status: 'timed_out' };
      }
      return { status: 'rejected', error };
    },
  );

  const timeoutPromise = new Promise<TimedRaceOutcome<T>>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve({ status: 'timed_out' });
    }, safeTimeoutMs);
  });

  try {
    return await Promise.race([guardedOperation, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

/**
 * Convenience wrapper around `raceWithTimeout` that returns the resolved value or `null`
 * if the operation times out or rejects, while suppressing late rejections.
 */
export async function withTimeoutOrNull<T>(
  operation: Promise<T>,
  timeoutMs: number,
  options?: RaceWithTimeoutOptions,
): Promise<T | null> {
  const outcome = await raceWithTimeout(operation, timeoutMs, options);
  return outcome.status === 'resolved' ? outcome.value : null;
}

export interface StageVisionLeaseRunnerOptions {
  /** Watchdog window in milliseconds after which an in-flight lease auto-expires. */
  leaseTimeoutMs: number;
  /** Clock provider (overridable in tests). */
  now?: () => number;
  /** Precondition checked before starting an initial or coalesced capture. */
  canRun: () => boolean;
  /** Executes a single frame capture + send attempt. */
  execute: (force: boolean) => Promise<boolean>;
}

export interface StageVisionLeaseRunner {
  run(force?: boolean): Promise<boolean>;
  reset(): void;
}

/**
 * Timestamped single-flight lease controller for live stage vision capture:
 * - Prevents overlapping captures while allowing `force=true` requests to coalesce into
 *   at most one follow-up rerun.
 * - Auto-expires leases that exceed `leaseTimeoutMs` so scheduled 1 FPS frames recover
 *   automatically even if an underlying capture hangs.
 * - Guards lease release with a monotonic token so a late-settling expired capture
 *   cannot release a newer lease.
 */
export function createStageVisionLeaseRunner(
  options: StageVisionLeaseRunnerOptions,
): StageVisionLeaseRunner {
  const leaseTimeoutMs = Math.max(1, Math.floor(options.leaseTimeoutMs));
  const now = options.now ?? (() => Date.now());

  let activeLease: { token: number; startedAt: number } | null = null;
  let leaseSeq = 0;
  let forcePending = false;
  let pendingForceWaiters: Array<(sent: boolean) => void> = [];

  const flushForceWaiters = (result: boolean): void => {
    if (pendingForceWaiters.length === 0) return;
    const waiters = pendingForceWaiters;
    pendingForceWaiters = [];
    for (const resolveWaiter of waiters) {
      resolveWaiter(result);
    }
  };

  const safeExecute = async (force: boolean): Promise<boolean> => {
    try {
      return await options.execute(force);
    } catch {
      return false;
    }
  };

  return {
    async run(force = false): Promise<boolean> {
      if (!options.canRun()) {
        return false;
      }

      const currentTime = now();
      if (activeLease !== null) {
        if (currentTime - activeLease.startedAt >= leaseTimeoutMs) {
          // Watchdog expired: abandon stale lease so scheduled frames resume automatically.
          activeLease = null;
          forcePending = false;
          flushForceWaiters(false);
        } else {
          if (force) {
            forcePending = true;
            return new Promise<boolean>((resolve) => {
              pendingForceWaiters.push(resolve);
            });
          }
          return false;
        }
      }

      const token = ++leaseSeq;
      activeLease = { token, startedAt: currentTime };

      try {
        const sent = await safeExecute(force);

        if (activeLease?.token === token && forcePending) {
          forcePending = false;
          const waiters = pendingForceWaiters;
          pendingForceWaiters = [];

          let rerunSent = false;
          if (options.canRun()) {
            activeLease.startedAt = now();
            rerunSent = await safeExecute(true);
          }
          for (const resolveWaiter of waiters) {
            resolveWaiter(rerunSent);
          }
        }

        return sent;
      } finally {
        if (activeLease?.token === token) {
          activeLease = null;
          forcePending = false;
          flushForceWaiters(false);
        }
      }
    },

    reset(): void {
      activeLease = null;
      forcePending = false;
      flushForceWaiters(false);
    },
  };
}
