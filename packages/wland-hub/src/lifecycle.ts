import { redactSecretText } from './redaction.js';

/**
 * Default per-step timeout for awaited hub shutdown teardown steps.
 * With 8 awaited teardown steps in `createHubServer().close()`, 500ms per step
 * bounds worst-case teardown to 4,000ms, fitting inside the 5,000ms CLI
 * force-exit timer budget with a 1,000ms margin.
 */
const DEFAULT_TEARDOWN_STEP_TIMEOUT_MS = 500;

/**
 * Default per-wave budgets for phased hub shutdown teardown.
 * Wave 1 (ingress/listeners: 500ms) + Wave 2 (parallel subsystems: 2,000ms)
 * + Wave 3 (reserved persistence flush: 1,500ms) = 4,000ms worst case,
 * leaving a 1,000ms safety margin inside `CLI_SHUTDOWN_FORCE_EXIT_MS` (5,000ms).
 */
export const DEFAULT_INGRESS_TEARDOWN_WAVE_TIMEOUT_MS = 500;
export const DEFAULT_SUBSYSTEM_TEARDOWN_WAVE_TIMEOUT_MS = 2_000;
export const DEFAULT_PERSISTENCE_TEARDOWN_WAVE_TIMEOUT_MS = 1_500;

/** Force-exit timer budget used by the CLI shutdown signal handler. */
export const CLI_SHUTDOWN_FORCE_EXIT_MS = 5_000;

export interface TeardownStep {
  name: string;
  run: () => void | Promise<void>;
}

export interface TeardownWave {
  name: string;
  timeoutMs?: number;
  steps: readonly TeardownStep[];
}

interface TeardownFailure {
  subsystem: string;
  error: Error;
}

export interface RunIsolatedTeardownOptions {
  stepTimeoutMs?: number;
  logError?: (message: string) => void;
}

interface RunPhasedTeardownOptions {
  defaultWaveTimeoutMs?: number;
  logError?: (message: string) => void;
}

export interface DegradedSubsystemEntry {
  subsystem: string;
  message: string;
}

function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new Error(typeof err === 'string' ? err : String(err));
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

async function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  // Prevent unhandled rejection if the underlying promise rejects after the timeout fires.
  void promise.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Execute every synchronous and asynchronous teardown step in sequence with
 * complete error isolation and a bounded per-step timeout on awaited steps.
 * Logs every failing subsystem and throws an `AggregateError` if one or more
 * steps fail.
 */
export async function runIsolatedTeardown(
  steps: readonly TeardownStep[],
  options?: RunIsolatedTeardownOptions,
): Promise<void> {
  const stepTimeoutMs =
    typeof options?.stepTimeoutMs === 'number' && Number.isFinite(options.stepTimeoutMs) && options.stepTimeoutMs > 0
      ? options.stepTimeoutMs
      : DEFAULT_TEARDOWN_STEP_TIMEOUT_MS;
  const logError = options?.logError ?? ((message: string) => console.error(message));

  const failures: TeardownFailure[] = [];

  for (const step of steps) {
    try {
      const result = step.run();
      if (isPromiseLike(result)) {
        await awaitWithTimeout(Promise.resolve(result), stepTimeoutMs);
      }
    } catch (err) {
      const error = toError(err);
      const taggedError = new Error(`[${step.name}] ${error.message}`, { cause: error });
      failures.push({ subsystem: step.name, error: taggedError });
      logError(`[hi0-hub] shutdown teardown failed subsystem=${step.name}: ${error.message}`);
    }
  }

  if (failures.length > 0) {
    const names = failures.map((f) => f.subsystem).join(', ');
    throw new AggregateError(
      failures.map((f) => f.error),
      `Hub shutdown failed in ${failures.length} subsystem(s): ${names}`,
    );
  }
}

/**
 * Execute ordered teardown waves sequentially while running steps inside each
 * wave concurrently with complete error isolation and a shared per-wave timeout
 * budget. Subsequent waves (such as a final persistence flush) always run even
 * if earlier waves report errors or timeouts.
 * Logs every failing subsystem and throws an `AggregateError` if one or more
 * steps fail.
 */
export async function runPhasedTeardown(
  waves: readonly TeardownWave[],
  options?: RunPhasedTeardownOptions,
): Promise<void> {
  const defaultWaveTimeoutMs =
    typeof options?.defaultWaveTimeoutMs === 'number' &&
    Number.isFinite(options.defaultWaveTimeoutMs) &&
    options.defaultWaveTimeoutMs > 0
      ? options.defaultWaveTimeoutMs
      : DEFAULT_TEARDOWN_STEP_TIMEOUT_MS;
  const logError = options?.logError ?? ((message: string) => console.error(message));

  const failures: TeardownFailure[] = [];

  for (const wave of waves) {
    const waveTimeoutMs =
      typeof wave.timeoutMs === 'number' && Number.isFinite(wave.timeoutMs) && wave.timeoutMs > 0
        ? wave.timeoutMs
        : defaultWaveTimeoutMs;
    const waveDeadlineMs = Date.now() + waveTimeoutMs;

    await Promise.all(
      wave.steps.map(async (step) => {
        try {
          const result = step.run();
          if (isPromiseLike(result)) {
            const remainingMs = Math.max(1, waveDeadlineMs - Date.now());
            try {
              await awaitWithTimeout(Promise.resolve(result), remainingMs);
            } catch (err) {
              if (err instanceof Error && err.message === `Timed out after ${remainingMs}ms`) {
                throw new Error(`Timed out after ${waveTimeoutMs}ms`, { cause: err });
              }
              throw err;
            }
          }
        } catch (err) {
          const error = toError(err);
          const taggedError = new Error(`[${step.name}] ${error.message}`, { cause: error });
          failures.push({ subsystem: step.name, error: taggedError });
          logError(`[hi0-hub] shutdown teardown failed subsystem=${step.name}: ${error.message}`);
        }
      }),
    );
  }

  if (failures.length > 0) {
    const names = failures.map((f) => f.subsystem).join(', ');
    throw new AggregateError(
      failures.map((f) => f.error),
      `Hub shutdown failed in ${failures.length} subsystem(s): ${names}`,
    );
  }
}

function formatTeardownErrorSummary(err: unknown): string {
  if (err instanceof AggregateError) {
    const details = err.errors
      .map((item) => (item instanceof Error ? item.message : String(item)))
      .filter(Boolean);
    return details.length > 0 ? `${err.message} (${details.join('; ')})` : err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

export interface CliShutdownDeps {
  close: () => Promise<void>;
  exit?: (code: number) => void;
  logError?: (message: string) => void;
  forceExitMs?: number;
}

/**
 * Create an idempotent CLI shutdown handler that awaits `close()`, logs any
 * teardown rejection summary, clears the force-exit timer, and exits with
 * code 0 on clean teardown or code 1 on any error.
 */
export function createCliShutdownHandler(
  deps: CliShutdownDeps,
): (requestedExitCode?: number) => Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const logError = deps.logError ?? ((message: string) => console.error(message));
  const forceExitMs =
    typeof deps.forceExitMs === 'number' && Number.isFinite(deps.forceExitMs) && deps.forceExitMs > 0
      ? deps.forceExitMs
      : CLI_SHUTDOWN_FORCE_EXIT_MS;

  let shutdownPromise: Promise<void> | null = null;

  return (requestedExitCode = 0) => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      let exitCode = requestedExitCode;
      const forceExitTimer = setTimeout(() => {
        logError(`[hi0-hub] shutdown timed out after ${forceExitMs}ms; forcing exit`);
        exit(1);
      }, forceExitMs);
      forceExitTimer.unref?.();
      try {
        await deps.close();
      } catch (err) {
        exitCode = 1;
        logError(`[hi0-hub] shutdown failed: ${formatTeardownErrorSummary(err)}`);
      } finally {
        clearTimeout(forceExitTimer);
        exit(exitCode);
      }
    })();
    return shutdownPromise;
  };
}

// Strip raw host paths (Windows drive/UNC paths and Unix absolute paths) without touching URLs.
const WINDOWS_DRIVE_PATH_RE = /\b[A-Za-z]:\\[^\s'"`,;()[\]{}]+/g;
const WINDOWS_UNC_PATH_RE = /\\\\[^\s'"`,;()[\]{}]+/g;
const UNIX_ABS_PATH_RE = /(?<![A-Za-z0-9:/])\/(?:[^\s'"`,;()[\]{}/]+\/)+[^\s'"`,;()[\]{}]*/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]+/g;

/**
 * Sanitize an error message for public health/status probes so it never leaks
 * secrets, bearer tokens, API keys, or raw host file paths.
 */
export function sanitizeDegradedMessage(err: unknown, maxLen = 200): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  const redacted = redactSecretText(raw)
    .replace(WINDOWS_DRIVE_PATH_RE, '[path]')
    .replace(WINDOWS_UNC_PATH_RE, '[path]')
    .replace(UNIX_ABS_PATH_RE, '[path]')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!redacted) return 'Subsystem startup failed';
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(1, maxLen - 1))}…`;
}
