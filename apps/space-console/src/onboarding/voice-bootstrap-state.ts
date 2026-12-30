import type { VoiceBootstrapPhase } from '@hi0/protocol';
import type { MessageKey } from '../i18n';

export type { VoiceBootstrapPhase };

/** Duration of the abyss veil opacity fade and orb dock return transition (ms). */
export const DAWN_REVEAL_DURATION_MS = 1_050;

/** Brief opening-speech beat in the dark abyss before unveiling smoothly mid-greeting once runtime is ready (ms). */
export const DAWN_ABYSS_GREETING_BEAT_MS = 3_200;

/** Bounded wait in `abyss` before allowing non-speech dawn reveal if Live Voice never starts speaking (ms). */
export const DAWN_ABYSS_VOICE_FALLBACK_TIMEOUT_MS = 8_000;

/** Quiet pause in `docked_missions` before gently hinting at the try-me mission capsules (ms). */
export const DOCKED_QUIET_PAUSE_MS = 6_500;

interface DawnReadinessInput {
  phase: VoiceBootstrapPhase;
  runtimeReady: boolean;
  greetingBeatElapsed: boolean;
  firstTurnCompleted: boolean;
  identitySaved: boolean;
  dawnApplied: boolean;
  voiceFallbackReady?: boolean;
}

/**
 * Pure gate controlling the Act 1 (`abyss`) -> Act 2 (`revealing`) dawn transition.
 * Once `runtimeReady` is true and the opening greeting has played for its initial abyss beat
 * (or finished / triggered `dawn_applied` / `identity_saved` / `voiceFallbackReady`), smoothly
 * lifts the black veil and docks the orb to the bottom bar without interrupting ongoing speech.
 */
export function shouldTriggerDawnReveal(input: DawnReadinessInput): boolean {
  if (input.phase !== 'abyss') return false;
  if (!input.runtimeReady) return false;
  return (
    input.greetingBeatElapsed ||
    input.firstTurnCompleted ||
    input.identitySaved ||
    input.dawnApplied ||
    Boolean(input.voiceFallbackReady)
  );
}

interface FirstTurnCompletionInput {
  phase: VoiceBootstrapPhase;
  status: 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';
  hasSpoken: boolean;
  assistantTurnCompletedCount: number;
}

/**
 * Pure detector for completion of the opening bootstrap greeting turn during `abyss`:
 * - Voice mode: speaking -> listening/idle transition
 * - Finalized assistant transcript: `assistantTurnCompletedCount >= 1` regardless of `silentMode`
 *   (ensures stalled playback or mic-denied fallback still completes dawn reveal once `runtimeReady` is true).
 * Never returns true mid-greeting before the turn finishes.
 */
export function hasCompletedBootstrapFirstTurn(input: FirstTurnCompletionInput): boolean {
  if (input.phase !== 'abyss') return false;
  if (input.assistantTurnCompletedCount >= 1) return true;
  return input.hasSpoken && (input.status === 'listening' || input.status === 'idle');
}

/**
 * Determines how a typed prompt submitted in the bottom bootstrap capsule is routed:
 * - When Live Voice is active, send a text turn over the live session.
 * - When Live Voice is inactive, dispatch the prompt to the managed agent and exit `abyss`.
 */
export function resolveBootstrapCapsuleSubmitAction(input: {
  liveVoiceActive: boolean;
}): 'live_text_turn' | 'prompt_and_exit_abyss' {
  return input.liveVoiceActive ? 'live_text_turn' : 'prompt_and_exit_abyss';
}

/**
 * Removes `?onboarding=...` from a URL while preserving all other query params and hash,
 * returning the cleaned relative path (`pathname + search + hash`) or `null` if unchanged.
 */
export function stripOnboardingQueryParam(href: string): string | null {
  try {
    const parsed = new URL(href, 'http://127.0.0.1');
    if (!parsed.searchParams.has('onboarding')) {
      return null;
    }
    parsed.searchParams.delete('onboarding');
    const qs = parsed.searchParams.toString();
    return `${parsed.pathname}${qs ? `?${qs}` : ''}${parsed.hash}`;
  } catch {
    return null;
  }
}

interface Act0BootstrapSnapshotLike {
  phase?: string | null;
  ready?: boolean | null;
  needsReboot?: boolean | null;
}

/**
 * Returns true while Act 0 is waiting for the initial runtime/engine check (`idle` or `checking`)
 * to resolve on a non-ready runtime so wake CTAs remain disabled until WSL2/engine readiness is verified.
 */
export function isAct0EngineCheckPending(input: {
  reconfigureMode: boolean;
  isReady: boolean;
  bootstrap: Act0BootstrapSnapshotLike | null | undefined;
}): boolean {
  if (input.reconfigureMode || input.isReady) return false;
  const phase = input.bootstrap?.phase ?? 'idle';
  return phase === 'idle' || phase === 'checking';
}

/**
 * Guards Act 0 direct wake transitions against missing engine, pending reboot, bootstrap errors,
 * or incomplete initial engine checks.
 */
export function canStartDirectWake(input: {
  reconfigureMode: boolean;
  exiting: boolean;
  isReady: boolean;
  isNeedEngine: boolean;
  isError: boolean;
  bootstrap: Act0BootstrapSnapshotLike | null | undefined;
  wslNeedsReboot?: boolean;
}): boolean {
  if (input.exiting) return false;
  if (input.reconfigureMode) return true;
  if (input.isNeedEngine || input.isError) return false;
  if (input.bootstrap?.phase === 'need_container_cli' || input.bootstrap?.phase === 'error') {
    return false;
  }
  if (Boolean(input.bootstrap?.needsReboot || input.wslNeedsReboot)) return false;
  if (isAct0EngineCheckPending(input)) return false;
  return true;
}

/**
 * Resolves how an onboarding wizard exit (External MCP, BYOK finish, skip, footer CTA)
 * should proceed based on runtime readiness:
 * - `'complete'` when reconfiguring or when the runtime is already ready (or no abyss bootstrap exists).
 * - `'block'` when not reconfiguring and `directWakeAllowed` is false (`idle`, `checking`, `need_container_cli`, `error`, `needsReboot`).
 * - `'abyss'` when not reconfiguring, `directWakeAllowed` is true, runtime is not yet ready, and voice bootstrap is available.
 */
export function resolveOnboardingExitAction(input: {
  reconfigureMode: boolean;
  directWakeAllowed: boolean;
  isReady: boolean;
  hasVoiceBootstrap: boolean;
}): 'block' | 'abyss' | 'complete' {
  if (input.reconfigureMode) return 'complete';
  if (!input.directWakeAllowed) return 'block';
  if (!input.isReady && input.hasVoiceBootstrap) return 'abyss';
  return 'complete';
}

/**
 * Guards persisting `hi0.onboarding.v1.done` and `POST /api/space/voice-bootstrap/complete`
 * so onboarding completion is only saved in reconfigure mode or once the runtime is ready.
 */
export function shouldPersistOnboardingCompletion(input: {
  reconfigureMode: boolean;
  waylandReady: boolean;
  bootstrapRuntimeReady: boolean;
}): boolean {
  return Boolean(input.reconfigureMode || input.waylandReady || input.bootstrapRuntimeReady);
}

type Act0PendingBrainWakeAction =
  | 'none'
  | 'clear'
  | 'wait'
  | 'wake_abyss'
  | 'enter_desktop';

/**
 * Resolves the lifecycle action for a saved Act 0 BYOK brain waiting for `directWakeAllowed`
 * to resume after initial engine checks complete. Clears stale pending wakes on modal close,
 * back navigation, reconfigure mode, or engine recovery / error transitions.
 */
export function resolveAct0PendingBrainWakeAction(input: {
  hasPendingWake: boolean;
  open: boolean;
  reconfigureMode: boolean;
  setupStep: string;
  exiting: boolean;
  wakingToAbyss: boolean;
  isReady: boolean;
  isNeedEngine: boolean;
  isError: boolean;
  bootstrap: Act0BootstrapSnapshotLike | null | undefined;
  wslNeedsReboot?: boolean;
  directWakeAllowed: boolean;
  hasVoiceBootstrapHandler: boolean;
}): Act0PendingBrainWakeAction {
  if (!input.hasPendingWake) return 'none';
  if (!input.open || input.reconfigureMode || input.setupStep !== 'byok-brain') {
    return 'clear';
  }
  if (
    input.isNeedEngine ||
    input.isError ||
    input.bootstrap?.phase === 'need_container_cli' ||
    input.bootstrap?.phase === 'error' ||
    Boolean(input.bootstrap?.needsReboot || input.wslNeedsReboot)
  ) {
    return 'clear';
  }
  if (input.exiting || input.wakingToAbyss) {
    return 'clear';
  }
  if (!input.directWakeAllowed) {
    return 'wait';
  }
  return !input.isReady && input.hasVoiceBootstrapHandler
    ? 'wake_abyss'
    : 'enter_desktop';
}

type AbyssBootstrapPollOutcome =
  | { kind: 'recover'; reason: 'need_container_cli' | 'needs_reboot' | 'error' }
  | { kind: 'progress'; ready: boolean; percent: number };

const ACTIVE_POST_CHECK_PHASES = new Set([
  'starting_engine',
  'downloading',
  'verifying',
  'importing',
  'starting_vm',
]);

/**
 * Evaluates a `/api/system/bootstrap` poll during Act 1 (`abyss`) so late `need_container_cli`,
 * `needsReboot`, or `error` states immediately return the user to `Hi0Onboarding` recovery UI.
 */
export function evaluateAbyssBootstrapPoll(bootstrap: {
  ready?: boolean | null;
  phase?: string | null;
  percent?: number | null;
  needsReboot?: boolean | null;
  error?: string | null;
}): AbyssBootstrapPollOutcome {
  const phase = bootstrap.phase ?? 'idle';
  const isBootReady = Boolean(bootstrap.ready || phase === 'ready');
  if (phase === 'need_container_cli') {
    return { kind: 'recover', reason: 'need_container_cli' };
  }
  if (Boolean(bootstrap.needsReboot)) {
    return { kind: 'recover', reason: 'needs_reboot' };
  }
  if (phase === 'error') {
    return { kind: 'recover', reason: 'error' };
  }
  if (
    !isBootReady &&
    typeof bootstrap.error === 'string' &&
    bootstrap.error.trim().length > 0 &&
    !ACTIVE_POST_CHECK_PHASES.has(phase)
  ) {
    return { kind: 'recover', reason: 'error' };
  }
  const pct = isBootReady
    ? 100
    : typeof bootstrap.percent === 'number' && Number.isFinite(bootstrap.percent)
      ? bootstrap.percent
      : 12;
  return { kind: 'progress', ready: isBootReady, percent: pct };
}

/**
 * Pressing Escape during `abyss` before the runtime is ready returns to `Hi0Onboarding`
 * instead of marking onboarding complete.
 */
export function resolveBootstrapEscapeAction(input: {
  bootstrapPhase: VoiceBootstrapPhase;
  bootstrapRuntimeReady: boolean;
}): 'return_to_onboarding' | 'complete' {
  if (input.bootstrapPhase === 'abyss' && !input.bootstrapRuntimeReady) {
    return 'return_to_onboarding';
  }
  return 'complete';
}

/**
 * Returns true when transitioning from Act 2 (`revealing`) to Act 3 (`docked_missions`)
 * with a ready runtime and onboarding completion has not yet been persisted for this run.
 */
export function shouldPersistOnboardingOnPhaseChange(input: {
  prevPhase: VoiceBootstrapPhase;
  nextPhase: VoiceBootstrapPhase;
  runtimeReady: boolean;
  alreadyPersisted: boolean;
}): boolean {
  if (input.alreadyPersisted || !input.runtimeReady) return false;
  return input.prevPhase === 'revealing' && input.nextPhase === 'docked_missions';
}

interface DockedMissionUserCaptionLike {
  text: string;
  final: boolean;
  updatedAt: number;
}

/**
 * Determines whether the optional try-me mission pills in `docked_missions` should dismiss
 * due to a newly finalized user voice turn or desktop occlusion (`backdropOccluded` becoming true).
 */
export function shouldDismissDockedMissions(input: {
  bootstrapPhase: VoiceBootstrapPhase;
  userCaption: DockedMissionUserCaptionLike | null;
  userCaptionBaseline: DockedMissionUserCaptionLike | null;
  backdropOccluded: boolean;
  backdropOccludedBaseline: boolean;
}): 'user_speech' | 'backdrop_occluded' | null {
  if (input.bootstrapPhase !== 'docked_missions') return null;
  const caption = input.userCaption;
  const isNewUserCaption =
    caption !== null &&
    (input.userCaptionBaseline === null ||
      caption !== input.userCaptionBaseline &&
        (caption.updatedAt !== input.userCaptionBaseline.updatedAt ||
          caption.text !== input.userCaptionBaseline.text ||
          caption.final !== input.userCaptionBaseline.final));
  if (isNewUserCaption && caption.final && caption.text.trim().length > 0) {
    return 'user_speech';
  }
  if (!input.backdropOccludedBaseline && input.backdropOccluded) {
    return 'backdrop_occluded';
  }
  return null;
}

type BootstrapVoiceToggleAction =
  | 'open_settings'
  | 'start_bootstrap_voice'
  | 'start_normal_voice_and_complete_bootstrap'
  | 'toggle_active_voice'
  | 'delegate_normal_toggle';

/**
 * Phase- and configuration-aware decision helper for Spirit Orb voice toggles and
 * voice-error Retry clicks:
 * - Always routes to Agent Settings when `!configured` (even while onboarding bootstrap is active).
 * - Outside bootstrap (`inactive`), delegates to normal Live Voice toggling.
 * - While voice is inactive or in `silentMode` during bootstrap:
 *   - Keeps `bootstrap: true` only during pre-greeting Act 1 (`abyss` with `!bootstrapGreetingStarted`).
 *   - Starts normal Live Voice (`bootstrap: false`) and completes bootstrap during `revealing`,
 *     `docked_missions`, or post-greeting `abyss`.
 * - When voice is already active and audible during bootstrap, toggles active voice cleanly.
 */
export function resolveBootstrapVoiceToggleAction(input: {
  configured: boolean;
  bootstrapPhase: VoiceBootstrapPhase;
  liveVoiceActive: boolean;
  silentMode: boolean;
  bootstrapGreetingStarted: boolean;
}): BootstrapVoiceToggleAction {
  if (!input.configured) {
    return 'open_settings';
  }
  if (input.bootstrapPhase === 'inactive') {
    return 'delegate_normal_toggle';
  }
  if (!input.liveVoiceActive || input.silentMode) {
    if (input.bootstrapPhase === 'abyss' && !input.bootstrapGreetingStarted) {
      return 'start_bootstrap_voice';
    }
    return 'start_normal_voice_and_complete_bootstrap';
  }
  return 'toggle_active_voice';
}

/**
 * Determines whether an automatic WebSocket reconnect (`onRetryDue`) during onboarding
 * bootstrap should keep `?bootstrap=1` or downgrade to normal Live Voice (`bootstrap: false`)
 * so the Hub never replays the Act 1 awakening greeting.
 */
export function shouldUseBootstrapOnReconnect(input: {
  bootstrapActive: boolean;
  bootstrapPhase?: VoiceBootstrapPhase;
  greetingStarted: boolean;
}): boolean {
  if (!input.bootstrapActive) return false;
  if (input.greetingStarted) return false;
  if (input.bootstrapPhase !== undefined && input.bootstrapPhase !== 'abyss') {
    return false;
  }
  return true;
}

interface BootstrapMissionSpec {
  readonly id: 'earnings' | 'hn' | 'briefing';
  readonly labelKey: MessageKey;
  readonly promptKey: MessageKey;
}

export const BOOTSTRAP_TRY_MISSIONS: readonly BootstrapMissionSpec[] = [
  {
    id: 'earnings',
    labelKey: 'onboarding.voice.bubbleEarnings',
    promptKey: 'onboarding.voice.missionPromptEarnings',
  },
  {
    id: 'hn',
    labelKey: 'onboarding.voice.bubbleHn',
    promptKey: 'onboarding.voice.missionPromptHn',
  },
  {
    id: 'briefing',
    labelKey: 'onboarding.voice.bubbleBriefing',
    promptKey: 'onboarding.voice.missionPromptBriefing',
  },
] as const;
