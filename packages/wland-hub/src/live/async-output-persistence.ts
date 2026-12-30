/**
 * Coalesced single-flight background task scheduler with clean disposal.
 * Collapses bursts within the same tick and any calls arriving while a run is
 * already in flight into at most one trailing execution.
 */
export function createCoalescedBackgroundTask<T>(
  run: (arg: T) => Promise<void>,
): { schedule: (arg: T) => void; dispose: () => void } {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let queued = false;
  let queuedArg!: T;

  const flush = async (arg: T): Promise<void> => {
    if (disposed) return;
    inFlight = true;
    try {
      await run(arg);
    } catch {
      // Non-fatal background task
    } finally {
      inFlight = false;
      if (!disposed && queued) {
        const nextArg = queuedArg;
        queued = false;
        schedule(nextArg);
      }
    }
  };

  const schedule = (arg: T): void => {
    if (disposed) return;
    queued = true;
    queuedArg = arg;
    if (inFlight || timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (disposed) return;
      const targetArg = queuedArg;
      queued = false;
      void flush(targetArg);
    }, 0);
    timer.unref?.();
  };

  const dispose = (): void => {
    disposed = true;
    queued = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return { schedule, dispose };
}

/**
 * Reserves a generation token for `outputId` and runs `save` asynchronously.
 * Invokes `onSavedPath` only if `isStillValid()` holds and `outputId` has not
 * been superseded by a newer generation.
 */
export function scheduleGuardedOutputSave(options: {
  outputId: string;
  saveGenerationByOutputId: Map<string, number>;
  save: () => Promise<{ path?: string } | null>;
  isStillValid: () => boolean;
  onSavedPath: (savedPath: string) => void;
}): number {
  const saveGen = (options.saveGenerationByOutputId.get(options.outputId) ?? 0) + 1;
  options.saveGenerationByOutputId.set(options.outputId, saveGen);
  void options
    .save()
    .catch(() => null)
    .then((saved) => {
      if (
        options.saveGenerationByOutputId.get(options.outputId) !== saveGen ||
        !options.isStillValid()
      ) {
        return;
      }
      const savedPath = saved?.path || undefined;
      if (savedPath) {
        options.onSavedPath(savedPath);
      }
    });
  return saveGen;
}
