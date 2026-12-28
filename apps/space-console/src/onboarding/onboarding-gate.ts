export type OnboardingGateState = 'checking' | 'open' | 'done';

export interface OnboardingStatusProbe {
  ok?: boolean;
  spaceInitialized?: boolean;
  onboardingCompleted?: boolean;
  agentConfigured?: boolean;
  vm?: { waylandReady?: boolean; vmRunning?: boolean };
  bootstrap?: {
    phase?: string;
    ready?: boolean;
    imagePresent?: boolean | null;
  };
}

export interface OnboardingServerProbe {
  space?: { ok?: boolean; initialized?: boolean } | null;
  status: OnboardingStatusProbe | null;
}

export type OnboardingServerDecision = 'skip' | 'open' | 'retry';

/**
 * Aligned to the 18-second WSL2 diagnostic budget in wland-hub (`wsl.exe --status` 10s + `--version` 8s)
 * plus a 1s grace margin so cold Windows boots never exhaust the probe prematurely.
 */
export const ONBOARDING_PROBE_BUDGET_MS = 19_000;

const ONBOARDING_PROBE_RETRY_SCHEDULE_MS = [200, 250, 350, 500, 750, 1000] as const;

export function getOnboardingProbeRetryDelayMs(attempt: number, isError = false): number {
  const index = Math.max(0, Math.min(attempt - 1, ONBOARDING_PROBE_RETRY_SCHEDULE_MS.length - 1));
  const base = ONBOARDING_PROBE_RETRY_SCHEDULE_MS[index] ?? 1000;
  return isError ? Math.min(1200, Math.round(base * 1.25)) : base;
}

/**
 * Determine whether an empty-localStorage launch (e.g. first visit after a Hub port change
 * or from an external browser) belongs to an already-configured user who should skip
 * first-run onboarding without any visual flash.
 *
 * Uses unauthenticated `GET /api/status` (`spaceInitialized`, `vm`, `bootstrap`) as the
 * primary input so Hub session auth delays on `/api/space` never block or bypass the gate.
 */
export function resolveOnboardingFromServer(probe: OnboardingServerProbe): OnboardingServerDecision {
  const { space, status } = probe;
  if (!status?.ok) {
    return 'retry';
  }
  const spaceInitialized =
    typeof status.spaceInitialized === 'boolean'
      ? status.spaceInitialized
      : space?.ok && typeof space.initialized === 'boolean'
        ? space.initialized
        : null;
  if (spaceInitialized === null) {
    return 'retry';
  }
  if (!spaceInitialized) {
    return 'open';
  }
  if (status.agentConfigured === false && !status.onboardingCompleted) {
    return 'open';
  }
  const vmReady = Boolean(status.vm?.waylandReady || status.vm?.vmRunning);
  const bs = status.bootstrap;
  const phase = bs?.phase;
  if (
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'importing' ||
    phase === 'need_container_cli' ||
    phase === 'error'
  ) {
    return 'open';
  }
  if (status.onboardingCompleted === true || bs === undefined) {
    return 'skip';
  }
  const runtimeReadyOrProvisioned = Boolean(
    vmReady ||
      bs?.ready ||
      bs?.imagePresent === true ||
      phase === 'ready' ||
      phase === 'starting_vm' ||
      phase === 'starting_engine',
  );
  if (runtimeReadyOrProvisioned) {
    return 'skip';
  }
  if (phase === 'checking' || phase === 'idle') {
    return 'retry';
  }
  // Existing space whose container runtime needs installation/download/recovery
  return 'open';
}

export interface RunOnboardingProbeOptions {
  fetchStatus: () => Promise<OnboardingStatusProbe | null>;
  budgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => boolean;
}

/**
 * Poll `/api/status` with exponential backoff up to `budgetMs` until the onboarding gate
 * resolves to `'skip'` (confirmed ready) or `'open'` (uninitialized, needs engine, error,
 * or budget exhausted without confirmed readiness). Never falls back to `'skip'` on timeout
 * or network/JSON errors.
 */
export async function runOnboardingProbe(
  options: RunOnboardingProbeOptions,
): Promise<'skip' | 'open' | 'cancelled'> {
  const budgetMs = options.budgetMs ?? ONBOARDING_PROBE_BUDGET_MS;
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const isCancelled = options.isCancelled ?? (() => false);
  const startedAt = now();
  let attempts = 0;

  while (!isCancelled()) {
    attempts += 1;
    let isError = false;
    try {
      const status = await options.fetchStatus();
      if (isCancelled()) return 'cancelled';
      const decision = resolveOnboardingFromServer({ status });
      if (decision === 'skip' || decision === 'open') {
        return decision;
      }
    } catch {
      if (isCancelled()) return 'cancelled';
      isError = true;
    }

    const elapsedMs = now() - startedAt;
    const remainingMs = budgetMs - elapsedMs;
    if (remainingMs <= 0) {
      return 'open';
    }
    const delayMs = Math.min(getOnboardingProbeRetryDelayMs(attempts, isError), remainingMs);
    await sleep(delayMs);
  }

  return 'cancelled';
}

export function shouldRetrySpaceCheckStatus(status: number): boolean {
  return status === 401 || status === 408 || status === 429 || status >= 500;
}

export interface FetchSpaceWithRetryOptions<T> {
  fetchSpace: () => Promise<{ ok: boolean; status: number; json: () => Promise<T> }>;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => boolean;
}

const SPACE_RETRY_SCHEDULE_MS = [350, 600, 1000, 1500] as const;

/**
 * Fetch `/api/space` with bounded retries for transient HTTP 401 (pending Hub session cookie),
 * 5xx, and network errors so workspace defaults hydrate once authentication completes.
 */
export async function fetchSpaceWithRetry<T>(
  options: FetchSpaceWithRetryOptions<T>,
): Promise<T | null> {
  const maxAttempts = options.maxAttempts ?? 24;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const isCancelled = options.isCancelled ?? (() => false);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isCancelled()) return null;
    let retryable = false;
    try {
      const res = await options.fetchSpace();
      if (isCancelled()) return null;
      if (res.ok) {
        return await res.json();
      }
      if (!shouldRetrySpaceCheckStatus(res.status)) {
        return null;
      }
      retryable = true;
    } catch {
      if (isCancelled()) return null;
      retryable = true;
    }

    if (!retryable || attempt >= maxAttempts) {
      return null;
    }
    const delayIdx = Math.min(attempt - 1, SPACE_RETRY_SCHEDULE_MS.length - 1);
    await sleep(SPACE_RETRY_SCHEDULE_MS[delayIdx] ?? 1500);
  }

  return null;
}

export function resolveInitialOnboardingGate(options: {
  search: string;
  doneFlag: string | null;
}): OnboardingGateState {
  const params = new URLSearchParams(options.search);
  if (params.get('embed') === '1') return 'done';
  if (params.get('onboarding') === '1') return 'open';
  if (params.get('onboarding') === '0') return 'done';
  if (options.doneFlag === 'true') return 'done';
  return 'checking';
}
