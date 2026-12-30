export const DEFAULT_LIVE_TOOL_CALL_TIMEOUT_MS = 30_000;

export const DEFAULT_LIVE_SLOW_TOOL_CALL_TIMEOUTS_MS: Readonly<Record<string, number>> = {
  capture_live_audio_clip: 60_000,
  synthesize_intelligent_ui: 90_000,
};

type ToolDeadlineRaceOutcome<T> =
  | { status: 'resolved'; value: T }
  | { status: 'rejected'; error: unknown }
  | { status: 'timed_out'; timeoutMs: number }
  | { status: 'aborted' };

function normalizePositiveTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return undefined;
  }
  return Math.max(1, Math.floor(raw));
}

export function resolveOptionalTimeoutMs(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    const normalized = normalizePositiveTimeoutMs(candidate);
    if (normalized !== undefined) {
      return normalized;
    }
  }
  return undefined;
}

export function resolveLiveToolCallTimeoutMs(
  toolName: string,
  defaultTimeoutMs?: number,
  overridesByName?: Readonly<Record<string, number>>,
): number {
  const override = normalizePositiveTimeoutMs(overridesByName?.[toolName]);
  if (override !== undefined) {
    return override;
  }
  const explicitDefault = normalizePositiveTimeoutMs(defaultTimeoutMs);
  if (explicitDefault !== undefined) {
    return explicitDefault;
  }
  return DEFAULT_LIVE_SLOW_TOOL_CALL_TIMEOUTS_MS[toolName] ?? DEFAULT_LIVE_TOOL_CALL_TIMEOUT_MS;
}

function raceWithToolDeadline<T>(
  run: (effectiveSignal?: AbortSignal) => T | Promise<T>,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    timeoutReason?: string;
    onTimeout?: () => void;
  } = {},
): Promise<ToolDeadlineRaceOutcome<T>> {
  const externalSignal = options.signal;
  if (externalSignal?.aborted) {
    return Promise.resolve({ status: 'aborted' });
  }

  const timeoutMs = normalizePositiveTimeoutMs(options.timeoutMs);
  const scopedController = timeoutMs !== undefined ? new AbortController() : null;
  const effectiveSignal = scopedController ? scopedController.signal : externalSignal;

  return new Promise<ToolDeadlineRaceOutcome<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    };

    const onExternalAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (scopedController && !scopedController.signal.aborted) {
        scopedController.abort(externalSignal?.reason);
      }
      resolve({ status: 'aborted' });
    };

    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const reason = new Error(options.timeoutReason ?? 'tool_timeout');
        if (scopedController && !scopedController.signal.aborted) {
          scopedController.abort(reason);
        }
        options.onTimeout?.();
        resolve({ status: 'timed_out', timeoutMs });
      }, timeoutMs);
      timer.unref?.();
    }

    let workPromise: Promise<T>;
    try {
      workPromise = Promise.resolve(run(effectiveSignal));
    } catch (error) {
      if (!settled) {
        settled = true;
        cleanup();
        resolve({ status: 'rejected', error });
      }
      return;
    }

    workPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ status: 'resolved', value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ status: 'rejected', error });
      },
    );
  });
}

export async function runLiveToolWithDeadline(
  name: string,
  callState: { abort: AbortController; cancelled: boolean; timedOut: boolean },
  run: (signal: AbortSignal) => Promise<Record<string, unknown>>,
  options: {
    defaultTimeoutMs?: number;
    overridesByName?: Readonly<Record<string, number>>;
    formatError: (err: unknown) => string;
  },
): Promise<{ cancelled: true } | { cancelled: false; isError: boolean; resultPayload: Record<string, unknown> }> {
  const timeoutMs = resolveLiveToolCallTimeoutMs(name, options.defaultTimeoutMs, options.overridesByName);
  const outcome = await raceWithToolDeadline(() => run(callState.abort.signal), {
    timeoutMs,
    signal: callState.abort.signal,
    timeoutReason: `tool_timeout:${name}`,
    onTimeout: () => {
      if (callState.cancelled) return;
      callState.timedOut = true;
      if (!callState.abort.signal.aborted) {
        callState.abort.abort(new Error(`tool_timeout:${name}`));
      }
    },
  });
  if (callState.cancelled || outcome.status === 'aborted') {
    return { cancelled: true };
  }
  if (outcome.status === 'timed_out') {
    return {
      cancelled: false,
      isError: true,
      resultPayload: { ok: false, error: 'tool_timeout', tool: name, timeoutMs: outcome.timeoutMs },
    };
  }
  if (outcome.status === 'rejected') {
    return {
      cancelled: false,
      isError: true,
      resultPayload: { ok: false, error: options.formatError(outcome.error) },
    };
  }
  return { cancelled: false, isError: false, resultPayload: outcome.value };
}

export async function executeSharedCapabilityWithDeadline<TCtx extends { readonly signal?: AbortSignal }>(
  name: string,
  args: Record<string, unknown>,
  ctx: TCtx,
  timeoutMs: number | undefined,
  execute: (args: Record<string, unknown>, ctx: TCtx) => Record<string, unknown> | Promise<Record<string, unknown>>,
  formatError: (err: unknown) => string,
): Promise<Record<string, unknown>> {
  if (ctx.signal?.aborted) {
    return { ok: false, aborted: true, error: 'capability_aborted', name };
  }
  const outcome = await raceWithToolDeadline(
    (effectiveSignal) => execute(args, effectiveSignal ? { ...ctx, signal: effectiveSignal } : ctx),
    { timeoutMs, signal: ctx.signal, timeoutReason: `tool_timeout:${name}` },
  );
  if (outcome.status === 'timed_out') {
    return { ok: false, error: 'tool_timeout', name, timeoutMs: outcome.timeoutMs };
  }
  if (outcome.status === 'aborted') {
    return { ok: false, aborted: true, error: 'capability_aborted', name };
  }
  if (outcome.status === 'rejected') {
    return { ok: false, error: formatError(outcome.error) || 'capability_execution_failed' };
  }
  const result = outcome.value;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return result;
  }
  return { ok: true, value: result };
}
