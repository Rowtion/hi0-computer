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

export type OnboardingServerDecision = 'skip' | 'open' | 'retry';

/**
 * Determine whether an empty-localStorage launch (e.g. first visit after a Hub port change
 * or from an external browser) belongs to an already-configured user who should skip
 * first-run onboarding without any visual flash.
 */
export function resolveOnboardingFromServer(
  probe: OnboardingServerProbe,
): OnboardingServerDecision {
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
    return 'open';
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
