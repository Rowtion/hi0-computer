import type { RuntimeBootstrapReadiness } from '@hi0/protocol';

export type RuntimeBootstrapPhase =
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

export interface BootstrapStartResponseLike {
  ok: boolean;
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
  spaceInitialized: boolean;
  targetDir: string;
  selectSpaceDir: (dir: string) => Promise<{ ok: boolean; spaceDir?: string }>;
  onSpaceSelected: (resolvedDir: string) => void;
  onBootstrap: (snapshot: RuntimeBootstrapSnapshot) => void;
  onClearWsError: () => void;
  onClearBootstrapStartError: () => void;
  onConfirmed: () => void;
  onVmAlreadyLive: (existingBootstrap: RuntimeBootstrapSnapshot | null) => void;
}): Promise<void> {
  const {
    fetchFn,
    isCancelled,
    hasStartedPrewarm,
    markPrewarmStarted,
    spaceInitialized,
    targetDir,
    selectSpaceDir,
    onSpaceSelected,
    onBootstrap,
    onClearWsError,
    onClearBootstrapStartError,
    onConfirmed,
    onVmAlreadyLive,
  } = options;

  let vmAlreadyLive = false;
  let bootData: { ok?: boolean; bootstrap?: RuntimeBootstrapSnapshot } | null = null;
  let bootResolved = false;

  const isBlockedForRecovery = (snapshot: RuntimeBootstrapSnapshot | undefined): boolean =>
    snapshot?.phase === 'error' ||
    snapshot?.phase === 'need_container_cli' ||
    Boolean(snapshot?.needsReboot);

  const reconcileLiveVm = (): void => {
    if (isCancelled() || !vmAlreadyLive) return;
    if (isBlockedForRecovery(bootData?.bootstrap)) return;
    if (bootData?.ok && bootData.bootstrap) {
      if (!bootData.bootstrap.ready) {
        onVmAlreadyLive(bootData.bootstrap);
      }
      return;
    }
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

  if (vmAlreadyLive) {
    if (!isBlockedForRecovery(bootData?.bootstrap)) {
      reconcileLiveVm();
      return;
    }
  }

  if (bootData?.ok && bootData.bootstrap) {
    onBootstrap(bootData.bootstrap);
    if (bootData.bootstrap.phase !== 'idle' || bootData.bootstrap.needsReboot) {
      onClearWsError();
      if (shouldClearBootstrapStartError(bootData.bootstrap)) {
        onClearBootstrapStartError();
      }
      onConfirmed();
    }
  }

  // Silent prewarm: auto-initialize default visible space dir and start container bootstrap
  // immediately when bootstrap is idle (or absent) and not blocked for recovery.
  if (!hasStartedPrewarm()) {
    markPrewarmStarted();
    const trimmedTargetDir = targetDir.trim();
    if (!spaceInitialized && trimmedTargetDir) {
      const selRes = await selectSpaceDir(trimmedTargetDir).catch(() => ({ ok: false as const }));
      if (!isCancelled() && selRes.ok) {
        onSpaceSelected(selRes.spaceDir || trimmedTargetDir);
      }
    }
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
        const startRes = await fetchFn('/api/system/bootstrap/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ forceRetry: false }),
        }).catch(() => null);
        const started = startRes
          ? ((await startRes.json().catch(() => null)) as {
              ok?: boolean;
              bootstrap?: RuntimeBootstrapSnapshot;
            } | null)
          : null;
        if (
          !isCancelled() &&
          started?.ok &&
          started.bootstrap &&
          (!vmAlreadyLive || started.bootstrap.ready)
        ) {
          onBootstrap(started.bootstrap);
        }
      }
    }
  }

  // Keep statusPromise observed (never rejects) without delaying prewarm above.
  void statusPromise;
}

export const ONBOARDING_BOOTSTRAP_FALLBACK_POLL_MS = 1_000;

export function mergeBootstrapReadinessSnapshot(
  prev: RuntimeBootstrapSnapshot | null,
  pushed: RuntimeBootstrapReadiness,
): RuntimeBootstrapSnapshot {
  const phase = pushed.phase as RuntimeBootstrapPhase;
  const percent =
    typeof pushed.percent === 'number' && Number.isFinite(pushed.percent)
      ? pushed.percent
      : (prev?.percent ?? 0);
  return {
    ...(prev ?? {
      downloadedBytes: 0,
      totalBytes: 0,
      speedBps: 0,
    }),
    phase,
    ready: Boolean(pushed.ready),
    percent,
    needsReboot: Boolean(pushed.needsReboot),
    error: pushed.error ?? null,
    errorCode: pushed.errorCode ?? null,
  };
}

export interface OnboardingBootstrapSyncOptions {
  controlWsOpen: boolean;
  initialPushed: RuntimeBootstrapReadiness | null;
  subscribePush: (listener: (bootstrap: RuntimeBootstrapReadiness) => void) => () => void;
  fetchBootstrap: () => Promise<RuntimeBootstrapSnapshot | null>;
  onSnapshot: (snap: RuntimeBootstrapSnapshot) => void;
  onPushed: (pushed: RuntimeBootstrapReadiness) => void;
  fallbackPollMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => number;
  clearIntervalFn?: (id: number) => void;
}

/**
 * Drive onboarding bootstrap progress from pushed `/ws/control` `runtime.readiness`
 * snapshots whenever connected, falling back to slower periodic `GET /api/system/bootstrap`
 * polling only while `/ws/control` is disconnected.
 */
export function startOnboardingBootstrapSync(options: OnboardingBootstrapSyncOptions): () => void {
  let cancelled = false;
  let timer: number | null = null;
  const setIntervalFn =
    options.setIntervalFn ?? ((fn: () => void, ms: number) => window.setInterval(fn, ms));
  const clearIntervalFn =
    options.clearIntervalFn ?? ((id: number) => window.clearInterval(id));
  const stopTimer = () => {
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  };

  const handlePush = (pushed: RuntimeBootstrapReadiness) => {
    if (cancelled) return;
    options.onPushed(pushed);
    if (pushed.ready || pushed.phase === 'ready') {
      stopTimer();
    }
  };

  const unsubscribe = options.subscribePush(handlePush);
  if (options.initialPushed) {
    handlePush(options.initialPushed);
  }

  const poll = async () => {
    try {
      const snap = await options.fetchBootstrap();
      if (cancelled || !snap) return;
      options.onSnapshot(snap);
      if (snap.ready || snap.phase === 'ready') {
        stopTimer();
      }
    } catch {
      // Retry next fallback tick or pushed readiness event
    }
  };

  if (!options.controlWsOpen || !options.initialPushed) {
    void poll();
  }

  if (!options.controlWsOpen) {
    const pollMs = options.fallbackPollMs ?? ONBOARDING_BOOTSTRAP_FALLBACK_POLL_MS;
    timer = setIntervalFn(() => {
      void poll();
    }, pollMs);
  }

  return () => {
    cancelled = true;
    unsubscribe();
    stopTimer();
  };
}
