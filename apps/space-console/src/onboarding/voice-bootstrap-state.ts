import type { VoiceBootstrapPhase } from '@hi0/protocol';
import type { MessageKey } from '../i18n';

export type { VoiceBootstrapPhase };

/** Duration of the abyss veil opacity fade and orb dock return transition (ms). */
export const DAWN_REVEAL_DURATION_MS = 1_050;

/** Brief opening-speech beat in the dark abyss before unveiling smoothly mid-greeting once runtime is ready (ms). */
export const DAWN_ABYSS_GREETING_BEAT_MS = 3_200;

/** Quiet pause in `docked_missions` before gently hinting at the try-me mission capsules (ms). */
export const DOCKED_QUIET_PAUSE_MS = 6_500;

interface DawnReadinessInput {
  phase: VoiceBootstrapPhase;
  runtimeReady: boolean;
  greetingBeatElapsed: boolean;
  firstTurnCompleted: boolean;
  identitySaved: boolean;
  dawnApplied: boolean;
}

/**
 * Pure gate controlling the Act 1 (`abyss`) -> Act 2 (`revealing`) dawn transition.
 * Once `runtimeReady` is true and the opening greeting has played for its initial abyss beat
 * (or finished / triggered `dawn_applied` / `identity_saved`), smoothly lifts the black veil
 * and docks the orb to the bottom bar without interrupting ongoing speech.
 */
export function shouldTriggerDawnReveal(input: DawnReadinessInput): boolean {
  if (input.phase !== 'abyss') return false;
  if (!input.runtimeReady) return false;
  return (
    input.greetingBeatElapsed ||
    input.firstTurnCompleted ||
    input.identitySaved ||
    input.dawnApplied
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
