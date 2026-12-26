/**
 * Lightweight synchronous WebAudio pre-unlock helper used by SpiritOrbDock
 * before LazyLiveVoiceRuntimeBridge loads.
 *
 * Intentionally has zero React or voice-runtime imports so SpiritOrbDock never
 * pulls LiveVoiceRuntimeBridge, useLiveDuplexVoice, or live-audio-output into
 * the initial bundle.
 */

interface AudioContextRefLike {
  current: AudioContext | null;
}

function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
}

/**
 * Synchronously create or reuse an AudioContext inside the active user-gesture
 * call stack and invoke `resume()` before queuing lazy voice commands.
 */
export function preUnlockAudioContext(ref: AudioContextRefLike): AudioContext | null {
  const AudioCtxCtor = getAudioContextConstructor();
  if (!AudioCtxCtor) return null;
  try {
    let ctx = ref.current;
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioCtxCtor();
      ref.current = ctx;
    }
    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      const resumeResult = ctx.resume();
      if (resumeResult && typeof resumeResult.catch === 'function') {
        void resumeResult.catch(() => undefined);
      }
    }
    return ctx;
  } catch {
    return null;
  }
}

/**
 * Close and clear any unclaimed pre-unlocked AudioContext so silent starts,
 * cancelled onboarding, or unmounts never leak audio resources.
 */
export function disposePreUnlockedAudioContext(ref: AudioContextRefLike): void {
  const ctx = ref.current;
  ref.current = null;
  if (!ctx || ctx.state === 'closed') return;
  try {
    const closeResult = ctx.close();
    if (closeResult && typeof closeResult.catch === 'function') {
      void closeResult.catch(() => undefined);
    }
  } catch {
    // Ignore close errors
  }
}
