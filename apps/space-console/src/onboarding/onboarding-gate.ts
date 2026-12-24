export type OnboardingGateState = 'checking' | 'open' | 'done';

export interface OnboardingServerProbe {
  space: { ok?: boolean; initialized?: boolean } | null;
  status: {
    ok?: boolean;
    vm?: { waylandReady?: boolean; vmRunning?: boolean };
    bootstrap?: {
      phase?: string;
      ready?: boolean;
      imagePresent?: boolean | null;
    };
  } | null;
}

export type OnboardingServerDecision = 'skip' | 'open' | 'recover' | 'retry';

/**
 * Determine whether an empty-localStorage launch (e.g. first visit after a Hub port change
 * or from an external browser) belongs to an already-configured user who should skip
 * first-run onboarding without any visual flash or enter non-blocking desktop recovery.
 */
export function resolveOnboardingFromServer(probe: OnboardingServerProbe): OnboardingServerDecision {
  const { space, status } = probe;
  if (!space?.ok) {
    return 'retry';
  }
  if (!space.initialized) {
    return 'open';
  }
  if (!status?.ok) {
    return 'retry';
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
    return 'recover';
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
  return 'recover';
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

export function resolveDownloadPercent(
  snap: {
    phase: string;
    ready: boolean;
    downloadedBytes: number;
    totalBytes: number;
    percent: number;
  } | null,
  confirmed: boolean,
): number | null {
  if (!confirmed || !snap || snap.ready || snap.phase !== 'downloading') {
    return null;
  }
  const hasRealBytes =
    (Number.isFinite(snap.totalBytes) && snap.totalBytes > 0) ||
    (Number.isFinite(snap.downloadedBytes) && snap.downloadedBytes > 0) ||
    (Number.isFinite(snap.percent) && snap.percent > 0);
  if (!hasRealBytes) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(snap.percent)));
}
