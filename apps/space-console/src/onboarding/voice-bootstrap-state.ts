import type { VoiceBootstrapPhase } from '@hi0/protocol';
import type { MessageKey } from '../i18n';

export type { VoiceBootstrapPhase };

/** Duration of the abyss veil opacity fade and orb dock return transition (ms). */
export const DAWN_REVEAL_DURATION_MS = 900;

/** Silence wait after the opening greeting finishes before unveiling automatically (ms). */
export const DAWN_POST_FIRST_TURN_SILENCE_MS = 5_000;

/** Quiet pause in `docked_missions` before gently hinting at the try-me mission capsules (ms). */
export const DOCKED_QUIET_PAUSE_MS = 6_500;

interface DawnReadinessInput {
  phase: VoiceBootstrapPhase;
  runtimeReady: boolean;
  firstTurnCompleted: boolean;
  userInteractionCount: number;
  identitySaved: boolean;
  dawnApplied: boolean;
  silenceAfterFirstTurnElapsed: boolean;
}

/**
 * Pure gate controlling the Act 1 (`abyss`) -> Act 2 (`revealing`) dawn transition.
 * Strictly forbids blind timer unveils mid-greeting: requires BOTH `runtimeReady`
 * AND `firstTurnCompleted`, plus either user engagement (`userInteractionCount > 0` /
 * `identitySaved` / `dawnApplied`) or 5s of post-greeting silence.
 */
export function shouldTriggerDawnReveal(input: DawnReadinessInput): boolean {
  if (input.phase !== 'abyss') return false;
  if (!input.runtimeReady) return false;
  if (!input.firstTurnCompleted) return false;
  return (
    input.userInteractionCount > 0 ||
    input.identitySaved ||
    input.dawnApplied ||
    input.silenceAfterFirstTurnElapsed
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
