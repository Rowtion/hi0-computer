import { resolveOnboardingExitAction } from './voice-bootstrap-state';

export interface OnboardingVoiceBootstrapOpts {
  runtimeReady: boolean;
  silent?: boolean;
  skipLiveVoice?: boolean;
}

interface ExecuteOnboardingExitOptions {
  reconfigureMode: boolean;
  directWakeAllowed: boolean | (() => boolean);
  isReady: boolean | (() => boolean);
  isSpaceInitialized: () => boolean;
  ensureSpaceInitialized: () => Promise<boolean>;
  isExitBlocked: () => boolean;
  isExitInFlight: () => boolean;
  setExitInFlight: (inFlight: boolean) => void;
  isStillOpen?: () => boolean;
  beforeSpaceInit?: () => Promise<boolean> | boolean;
  preferAbyssWhenReady?: boolean;
  silent?: boolean;
  skipLiveVoice?: boolean;
  cancelVoicePrepOnFailure?: boolean;
  useVoiceSessionOnComplete?: boolean;
  onStartVoiceBootstrap?: (opts: OnboardingVoiceBootstrapOpts) => boolean | void;
  onCancelVoiceBootstrapPrep?: () => void;
  onWaking: () => void;
  onWakeRejected?: () => void;
  onExiting: () => void;
  onScheduleComplete: (callback: () => void) => void;
  onStartVoiceSession?: () => void;
  onComplete: () => void;
}

/**
 * Coordinates every non-cancel onboarding exit through one space-gated sequence:
 * 1. Guard against duplicate/concurrent exits.
 * 2. Resolve the exit action (`block`, `abyss`, or `complete`).
 * 3. Run any optional pre-exit check (e.g., mic permission on `byok-voice`).
 * 4. Await `ensureSpaceInitialized()` in non-reconfigure mode when the workspace
 *    is not yet initialized (canceling prepared voice audio on failure).
 * 5. Dispatch Act 1 wake (verifying boolean acceptance from `App.tsx` before
 *    entering `wakingToAbyss`) or schedule desktop/voice-session completion.
 *
 * When `reconfigureMode` is true or `isSpaceInitialized()` is already true and
 * no async `beforeSpaceInit` is provided, steps 1-5 execute synchronously inside
 * the originating user click stack so WebAudio/mic unlock remains gesture-scoped.
 */
export async function executeOnboardingExit(
  options: ExecuteOnboardingExitOptions,
): Promise<boolean> {
  const {
    reconfigureMode,
    directWakeAllowed,
    isReady,
    isSpaceInitialized,
    ensureSpaceInitialized,
    isExitBlocked,
    isExitInFlight,
    setExitInFlight,
    isStillOpen,
    beforeSpaceInit,
    preferAbyssWhenReady = false,
    silent = true,
    skipLiveVoice,
    cancelVoicePrepOnFailure = false,
    useVoiceSessionOnComplete = false,
    onStartVoiceBootstrap,
    onCancelVoiceBootstrapPrep,
    onWaking,
    onWakeRejected,
    onExiting,
    onScheduleComplete,
    onStartVoiceSession,
    onComplete,
  } = options;

  const readDirectWakeAllowed = () =>
    typeof directWakeAllowed === 'function' ? directWakeAllowed() : directWakeAllowed;
  const readIsReady = () => (typeof isReady === 'function' ? isReady() : isReady);

  if (isExitBlocked() || isExitInFlight()) {
    return false;
  }

  const baseAction = resolveOnboardingExitAction({
    reconfigureMode,
    directWakeAllowed: readDirectWakeAllowed(),
    isReady: readIsReady(),
    hasVoiceBootstrap: Boolean(onStartVoiceBootstrap),
  });
  if (baseAction === 'block') {
    return false;
  }

  const exitAction: 'abyss' | 'complete' =
    !reconfigureMode && preferAbyssWhenReady && Boolean(onStartVoiceBootstrap)
      ? 'abyss'
      : baseAction;

  setExitInFlight(true);
  let transitioned = false;

  try {
    if (beforeSpaceInit) {
      const preCheckOk = await beforeSpaceInit();
      if (!preCheckOk) {
        if (cancelVoicePrepOnFailure && !reconfigureMode) {
          onCancelVoiceBootstrapPrep?.();
        }
        return false;
      }
      if ((isStillOpen && !isStillOpen()) || !readDirectWakeAllowed()) {
        if (cancelVoicePrepOnFailure && !reconfigureMode) {
          onCancelVoiceBootstrapPrep?.();
        }
        return false;
      }
    }

    if (!reconfigureMode && !isSpaceInitialized()) {
      const spaceReady = await ensureSpaceInitialized();
      if (!spaceReady) {
        if (cancelVoicePrepOnFailure) {
          onCancelVoiceBootstrapPrep?.();
        }
        return false;
      }
      if ((isStillOpen && !isStillOpen()) || !readDirectWakeAllowed()) {
        if (cancelVoicePrepOnFailure) {
          onCancelVoiceBootstrapPrep?.();
        }
        return false;
      }
    }

    if (exitAction === 'abyss' && onStartVoiceBootstrap) {
      const wakeOpts: OnboardingVoiceBootstrapOpts = {
        runtimeReady: preferAbyssWhenReady ? readIsReady() : false,
        silent,
        ...(skipLiveVoice !== undefined ? { skipLiveVoice } : {}),
      };
      const accepted = onStartVoiceBootstrap(wakeOpts);
      if (accepted === false) {
        onWakeRejected?.();
        if (!reconfigureMode) {
          onCancelVoiceBootstrapPrep?.();
        }
        return false;
      }
      onWaking();
      transitioned = true;
      return true;
    }

    onExiting();
    transitioned = true;
    onScheduleComplete(() => {
      if (useVoiceSessionOnComplete && onStartVoiceSession) {
        onStartVoiceSession();
      } else {
        onComplete();
      }
    });
    return true;
  } finally {
    if (!transitioned) {
      setExitInFlight(false);
    }
  }
}
