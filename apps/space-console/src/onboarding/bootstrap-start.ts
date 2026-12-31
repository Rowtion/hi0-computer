type RuntimeBootstrapPhase =
  | 'idle'
  | 'checking'
  | 'need_container_cli'
  | 'starting_engine'
  | 'downloading'
  | 'verifying'
  | 'importing'
  | 'starting_vm'
  | 'ready'
  | 'error';

export type RuntimeBackgroundUpdateStatus =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'staged'
  | 'up_to_date'
  | 'error';

export interface RuntimeBootstrapSnapshot {
  phase: RuntimeBootstrapPhase;
  ready: boolean;
  hostPlatform?: string;
  runtimeEngine?: 'apple-container' | 'wsl2' | 'docker' | 'podman';
  needsReboot?: boolean;
  containerCliInstalled?: boolean | null;
  imagePresent?: boolean | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  containerDownloadUrl?: string;
  error: string | null;
  errorCode?: string | null;
  installedImageVersion?: string | null;
  installedImageSha256?: string | null;
  backgroundUpdateStatus?: RuntimeBackgroundUpdateStatus;
  stagedUpdateReady?: boolean;
  stagedUpdateVersion?: string | null;
  stagedUpdateSha256?: string | null;
}

export type BootstrapStartResult =
  | { ok: true; bootstrap: RuntimeBootstrapSnapshot | null }
  | { ok: false; error: string };

interface BootstrapStartResponseLike {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
}

export type BootstrapStartFetch = (
  input: string,
  init?: RequestInit,
) => Promise<BootstrapStartResponseLike>;

export interface OnboardingErrorVisibility {
  isReady: boolean;
  isError: boolean;
  errorBarMessage: string | null;
  hidePrimaryFooterCta: boolean;
  hideWorkspaceFooter: boolean;
  showWorkspaceError: boolean;
}

/**
 * Parses a POST /api/system/bootstrap/start response.
 * Requires both HTTP 2xx (`responseOk`) and `{ ok: true }` in the payload.
 * Accepts VM-only `{ ok: true }` responses that omit `bootstrap`.
 */
export function parseBootstrapStartResponse(
  responseOk: boolean,
  payload: unknown,
  fallbackError: string,
): BootstrapStartResult {
  const data =
    payload && typeof payload === 'object'
      ? (payload as { ok?: unknown; bootstrap?: unknown; error?: unknown })
      : null;

  if (responseOk && data?.ok === true) {
    const bootstrap =
      data.bootstrap && typeof data.bootstrap === 'object'
        ? (data.bootstrap as RuntimeBootstrapSnapshot)
        : null;
    return { ok: true, bootstrap };
  }

  const rawError = typeof data?.error === 'string' ? data.error.trim() : '';
  return {
    ok: false,
    error: rawError || fallbackError,
  };
}

/**
 * Triggers POST /api/system/bootstrap/start and always resolves to an explicit
 * result rather than throwing or silently ignoring failed responses.
 */
export async function requestBootstrapStart(
  fetchFn: BootstrapStartFetch,
  fallbackError: string,
): Promise<BootstrapStartResult> {
  try {
    const res = await fetchFn('/api/system/bootstrap/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceRetry: true }),
    });
    const payload = await res.json().catch(() => null);
    return parseBootstrapStartResponse(res.ok, payload, fallbackError);
  } catch (err) {
    const rawError = err instanceof Error ? err.message.trim() : '';
    return {
      ok: false,
      error: rawError || fallbackError,
    };
  }
}

/**
 * Returns true when a polled bootstrap snapshot represents active progress or
 * readiness and should clear any stale bootstrap start error.
 */
export function shouldClearBootstrapStartError(
  snapshot: Pick<RuntimeBootstrapSnapshot, 'phase' | 'ready'> | null | undefined,
): boolean {
  if (!snapshot) return false;
  if (snapshot.ready || snapshot.phase === 'ready') return true;
  return (
    snapshot.phase !== 'idle' &&
    snapshot.phase !== 'error' &&
    snapshot.phase !== 'need_container_cli'
  );
}

/**
 * Computes error and footer CTA visibility for onboarding so failed bootstrap
 * start or retry attempts always keep an error message and action button visible.
 */
export function computeOnboardingErrorVisibility(input: {
  reconfigureMode: boolean;
  confirmed: boolean;
  bootstrap: Pick<RuntimeBootstrapSnapshot, 'phase' | 'ready' | 'error'> | null;
  bootstrapStartError: string | null;
  wsError: string | null;
  setupStep: string;
}): OnboardingErrorVisibility {
  const { reconfigureMode, confirmed, bootstrap, bootstrapStartError, wsError, setupStep } = input;
  const isReady =
    reconfigureMode || (confirmed && Boolean(bootstrap?.ready || bootstrap?.phase === 'ready'));
  const isError =
    !reconfigureMode &&
    confirmed &&
    !isReady &&
    (bootstrap?.phase === 'error' || Boolean(bootstrapStartError));
  const errorBarMessage = isError ? (bootstrapStartError ?? bootstrap?.error ?? null) : null;
  const hidePrimaryFooterCta =
    (confirmed && !isReady && !isError) ||
    (isReady && setupStep !== 'byo-agent' && setupStep !== 'byo-agent-handoff');
  const hideWorkspaceFooter = confirmed;
  const showWorkspaceError = !isReady && !hideWorkspaceFooter && Boolean(wsError);

  return {
    isReady,
    isError,
    errorBarMessage,
    hidePrimaryFooterCta,
    hideWorkspaceFooter,
    showWorkspaceError,
  };
}

/**
 * Awaits an optional `onAgentChanged` status refresh callback so downstream
 * consumers (such as `liveVoice.prewarmMic()`) observe updated `configured`
 * state before wake controls unlock, while swallowing refresh errors so the
 * verification form never remains stuck.
 */
export async function awaitAgentChangedRefresh(
  onAgentChanged?: () => Promise<unknown> | void,
): Promise<void> {
  if (!onAgentChanged) return;
  try {
    await onAgentChanged();
  } catch {
    // Non-fatal: key verification already succeeded; still unlock wake controls
  }
}

interface SpaceSelectResult {
  ok: boolean;
  spaceDir?: string;
  error?: string;
}

/**
 * Ensures the Hub workspace directory is initialized before a first-run Act 0
 * exit closes onboarding. Resolves the target directory from onboarding state
 * or a single fallback `GET /api/space` fetch, deduplicates via the shared
 * `selectSpaceDir` runner, and surfaces errors instead of silently continuing.
 */
export async function ensureOnboardingSpaceInitialized(options: {
  reconfigureMode: boolean;
  isSpaceInitialized: () => boolean;
  candidateDir: string;
  fetchFn: BootstrapStartFetch;
  selectSpaceDir: (dir: string) => Promise<SpaceSelectResult>;
  onSpaceSelected: (resolvedDir: string) => void;
  onClearWsError: () => void;
  onError: (message: string) => void;
  fallbackError: string;
}): Promise<boolean> {
  const {
    reconfigureMode,
    isSpaceInitialized,
    candidateDir,
    fetchFn,
    selectSpaceDir,
    onSpaceSelected,
    onClearWsError,
    onError,
    fallbackError,
  } = options;

  if (reconfigureMode || isSpaceInitialized()) {
    return true;
  }

  onClearWsError();
  let targetDir = candidateDir.trim();

  if (!targetDir) {
    try {
      const res = await fetchFn('/api/space');
      const data = res.ok
        ? ((await res.json().catch(() => null)) as {
            ok?: boolean;
            initialized?: boolean;
            spaceDir?: string;
            defaultSpaceDir?: string;
          } | null)
        : null;
      if (data?.ok) {
        if (data.initialized && data.spaceDir?.trim()) {
          onSpaceSelected(data.spaceDir.trim());
          return true;
        }
        targetDir = (data.defaultSpaceDir || data.spaceDir || '').trim();
      }
    } catch {
      // Fall through to empty-path error handling below
    }
  }

  if (!targetDir) {
    onError(fallbackError);
    return false;
  }

  try {
    const selRes = await selectSpaceDir(targetDir);
    if (!selRes.ok) {
      onError(selRes.error?.trim() || fallbackError);
      return false;
    }
    const resolvedDir = selRes.spaceDir?.trim() || targetDir;
    onSpaceSelected(resolvedDir);
    return true;
  } catch (err) {
    const rawError = err instanceof Error ? err.message.trim() : '';
    onError(rawError || fallbackError);
    return false;
  }
}

const DEFAULT_PREWARM_FALLBACK_ERROR = 'Failed to start runtime';
const DEFAULT_PREWARM_MAX_START_ATTEMPTS = 3;
const DEFAULT_PREWARM_RETRY_BASE_MS = 300;

export function isBootstrapManagerUnconfiguredError(error: string): boolean {
  return /Bootstrap manager not configured/i.test(error);
}

export function createSyntheticReadyBootstrapSnapshot(): RuntimeBootstrapSnapshot {
  return {
    phase: 'ready',
    ready: true,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 100,
    speedBps: 0,
    error: null,
  };
}

function isRetryablePrewarmStartFailure(
  status: number | undefined,
  payload: unknown,
  networkError: boolean,
): boolean {
  if (networkError) return true;
  if (status === 401) return true;
  if (typeof status === 'number' && status >= 500 && status !== 501 && status < 600) {
    return true;
  }
  const code =
    payload && typeof payload === 'object' ? (payload as { code?: unknown }).code : undefined;
  return code === 'AUTH_REQUIRED';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Coordinates Act 0 onboarding startup so `selectSpaceDir` and
 * `POST /api/system/bootstrap/start` fire immediately after reading the fast
 * in-memory `GET /api/system/bootstrap` snapshot instead of blocking behind
 * `GET /api/status` (which triggers cold VM probes on Windows WSL2).
 *
 * `GET /api/status` runs in parallel and reconciles asynchronously: if it
 * reports an already-live VM, onboarding transitions directly to `ready`
 * without duplicating `POST /api/system/bootstrap/start` calls.
 */
export async function runOnboardingPrewarm(options: {
  fetchFn: BootstrapStartFetch;
  isCancelled: () => boolean;
  hasStartedPrewarm: () => boolean;
  markPrewarmStarted: () => void;
  resetPrewarmStarted?: () => void;
  hasStartedSpaceSelect?: () => boolean;
  markSpaceSelectStarted?: () => void;
  resetSpaceSelectStarted?: () => void;
  spaceInitialized: boolean;
  targetDir: string;
  selectSpaceDir: (dir: string) => Promise<SpaceSelectResult>;
  onSpaceSelected: (resolvedDir: string) => void;
  onBootstrap: (snapshot: RuntimeBootstrapSnapshot) => void;
  onClearWsError: () => void;
  onClearBootstrapStartError: () => void;
  onBootstrapStartError?: (message: string) => void;
  fallbackError?: string;
  maxStartAttempts?: number;
  retryDelayMs?: number | ((attempt: number) => number);
  sleep?: (ms: number) => Promise<void>;
  onConfirmed: () => void;
  onVmAlreadyLive: (existingBootstrap: RuntimeBootstrapSnapshot | null) => void;
}): Promise<void> {
  const {
    fetchFn,
    isCancelled,
    hasStartedPrewarm,
    markPrewarmStarted,
    resetPrewarmStarted,
    hasStartedSpaceSelect,
    markSpaceSelectStarted,
    resetSpaceSelectStarted,
    spaceInitialized,
    targetDir,
    selectSpaceDir,
    onSpaceSelected,
    onBootstrap,
    onClearWsError,
    onClearBootstrapStartError,
    onBootstrapStartError,
    fallbackError,
    maxStartAttempts,
    retryDelayMs,
    sleep = defaultSleep,
    onConfirmed,
    onVmAlreadyLive,
  } = options;

  let vmAlreadyLive = false;
  let bootData: { ok?: boolean; bootstrap?: RuntimeBootstrapSnapshot } | null = null;
  let bootResolved = false;
  let bootstrapApplied = false;

  const isBlockedForRecovery = (snapshot: RuntimeBootstrapSnapshot | undefined): boolean =>
    snapshot?.phase === 'error' ||
    snapshot?.phase === 'need_container_cli' ||
    Boolean(snapshot?.needsReboot);

  const reconcileLiveVm = (): void => {
    if (isCancelled() || !vmAlreadyLive) return;
    if (isBlockedForRecovery(bootData?.bootstrap)) return;
    if (bootData?.ok && bootData.bootstrap) {
      if (!bootData.bootstrap.ready || !bootstrapApplied) {
        bootstrapApplied = true;
        onVmAlreadyLive(bootData.bootstrap);
      }
      return;
    }
    bootstrapApplied = true;
    onVmAlreadyLive(null);
  };

  // Start GET /api/status in parallel without blocking bootstrap prewarm.
  const statusPromise = Promise.resolve()
    .then(() => fetchFn('/api/status'))
    .then((r) =>
      r.ok
        ? (r.json().catch(() => null) as Promise<{
            ok?: boolean;
            vm?: { waylandReady?: boolean; vmRunning?: boolean };
          } | null>)
        : null,
    )
    .catch(() => null)
    .then((statusData) => {
      if (statusData?.ok && statusData.vm?.waylandReady === true) {
        vmAlreadyLive = true;
        if (bootResolved) {
          reconcileLiveVm();
        }
      }
    });

  // Read the fast in-memory bootstrap state first.
  bootData = await Promise.resolve()
    .then(() => fetchFn('/api/system/bootstrap'))
    .then((r) =>
      r.ok
        ? (r.json().catch(() => null) as Promise<{
            ok?: boolean;
            bootstrap?: RuntimeBootstrapSnapshot;
          } | null>)
        : null,
    )
    .catch(() => null);
  bootResolved = true;

  if (isCancelled()) return;

  const liveVmReadyToReconcile = vmAlreadyLive && !isBlockedForRecovery(bootData?.bootstrap);
  if (liveVmReadyToReconcile) {
    reconcileLiveVm();
  } else if (bootData?.ok && bootData.bootstrap) {
    bootstrapApplied = true;
    onBootstrap(bootData.bootstrap);
    if (bootData.bootstrap.phase !== 'idle' || bootData.bootstrap.needsReboot) {
      onClearWsError();
      if (shouldClearBootstrapStartError(bootData.bootstrap)) {
        onClearBootstrapStartError();
      }
      onConfirmed();
    }
  }

  // Auto-initialize default visible space dir independently of the bootstrap prewarm latch
  // so an empty targetDir on mount or a transient failure never permanently blocks space selection.
  const trimmedTargetDir = targetDir.trim();
  if (!spaceInitialized && trimmedTargetDir && !(hasStartedSpaceSelect?.() ?? false)) {
    markSpaceSelectStarted?.();
    const selRes = await selectSpaceDir(trimmedTargetDir).catch(() => ({ ok: false as const }));
    if (selRes.ok) {
      onSpaceSelected(selRes.spaceDir || trimmedTargetDir);
    } else {
      resetSpaceSelectStarted?.();
    }
  }

  if (isCancelled() || liveVmReadyToReconcile) return;

  // Silent prewarm: start container bootstrap immediately when bootstrap is idle (or absent)
  // and not blocked for recovery.
  if (!hasStartedPrewarm()) {
    markPrewarmStarted();
    if (!isCancelled()) {
      onConfirmed();
      const initialPhase = bootData?.bootstrap?.phase;
      const alreadyBlockedForRecovery = isBlockedForRecovery(bootData?.bootstrap);
      const shouldStartBootstrap =
        !vmAlreadyLive &&
        !bootData?.bootstrap?.ready &&
        !alreadyBlockedForRecovery &&
        (initialPhase === undefined || initialPhase === 'idle');
      if (shouldStartBootstrap) {
        const effectiveFallbackError = fallbackError?.trim() || DEFAULT_PREWARM_FALLBACK_ERROR;
        const maxAttempts = Math.max(
          1,
          Math.floor(maxStartAttempts ?? DEFAULT_PREWARM_MAX_START_ATTEMPTS),
        );
        const resolveRetryDelay = (attempt: number): number => {
          if (typeof retryDelayMs === 'function') return Math.max(0, retryDelayMs(attempt));
          if (typeof retryDelayMs === 'number') return Math.max(0, retryDelayMs);
          return attempt * DEFAULT_PREWARM_RETRY_BASE_MS;
        };

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (isCancelled()) {
            resetPrewarmStarted?.();
            break;
          }
          if (vmAlreadyLive) {
            break;
          }

          let parsed: BootstrapStartResult;
          let status: number | undefined;
          let payload: unknown = null;
          let networkError = false;

          try {
            const startRes = await fetchFn('/api/system/bootstrap/start', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ forceRetry: false }),
            });
            status = startRes.status;
            payload = await startRes.json().catch(() => null);
            parsed = parseBootstrapStartResponse(startRes.ok, payload, effectiveFallbackError);
          } catch (err) {
            networkError = true;
            const rawError = err instanceof Error ? err.message.trim() : '';
            parsed = {
              ok: false,
              error: rawError || effectiveFallbackError,
            };
          }

          if (parsed.ok) {
            if (!isCancelled()) {
              onClearBootstrapStartError();
              if (parsed.bootstrap && (!vmAlreadyLive || parsed.bootstrap.ready)) {
                onBootstrap(parsed.bootstrap);
              }
            }
            break;
          }

          if (isBootstrapManagerUnconfiguredError(parsed.error)) {
            if (!isCancelled() && !vmAlreadyLive) {
              onClearBootstrapStartError();
              onBootstrap(createSyntheticReadyBootstrapSnapshot());
            }
            break;
          }

          if (isCancelled()) {
            resetPrewarmStarted?.();
            break;
          }

          if (vmAlreadyLive) {
            break;
          }

          const shouldRetry =
            attempt < maxAttempts && isRetryablePrewarmStartFailure(status, payload, networkError);
          if (shouldRetry) {
            const delayMs = resolveRetryDelay(attempt);
            if (delayMs > 0) {
              await sleep(delayMs);
            }
            continue;
          }

          resetPrewarmStarted?.();
          onBootstrapStartError?.(parsed.error);
          break;
        }
      }
    }
  }

  // Keep statusPromise observed (never rejects) without delaying prewarm above.
  void statusPromise;
}
