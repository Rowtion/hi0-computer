/**
 * Tactile Web Audio chime synthesizer for Live Duplex Voice activation & deactivation.
 *
 * Uses a dedicated lightweight UI AudioContext (isolated from the duplex mic/playback
 * AudioContext and speaker RMS analyser) and fires synchronously inside the user's
 * click/keyboard gesture (~160-210ms warm harmonic envelope at moderate gain) so:
 * 1. Feedback is instantaneous at t = 0ms (before WebSocket / Gemini handshake finishes).
 * 2. The short non-speech chime finishes cleanly without tripping macOS CoreAudio AEC
 *    or clipping the user's opening spoken syllables.
 * 3. Zero external audio assets or network fetches are required.
 */

export type LiveVoiceChimeKind = 'start' | 'stop';

export interface ChimeToneStep {
  readonly frequencyHz: number;
  readonly overtoneHz: number;
  readonly delaySec: number;
  readonly attackSec: number;
  readonly durationSec: number;
  readonly peakGain: number;
}

export const LIVE_VOICE_CHIME_PRESETS: Readonly<Record<LiveVoiceChimeKind, readonly ChimeToneStep[]>> = {
  // Crisp warm ascending perfect fifth (F5 -> C6): unmistakable "awake & listening" cue (~210ms)
  start: [
    {
      frequencyHz: 698.46,
      overtoneHz: 1396.91,
      delaySec: 0,
      attackSec: 0.011,
      durationSec: 0.145,
      peakGain: 0.135,
    },
    {
      frequencyHz: 1046.5,
      overtoneHz: 2093.0,
      delaySec: 0.052,
      attackSec: 0.012,
      durationSec: 0.165,
      peakGain: 0.145,
    },
  ],
  // Soft descending fourth (C6 -> G5): calm "voice off" confirmation (~155ms)
  stop: [
    {
      frequencyHz: 1046.5,
      overtoneHz: 2093.0,
      delaySec: 0,
      attackSec: 0.01,
      durationSec: 0.095,
      peakGain: 0.088,
    },
    {
      frequencyHz: 783.99,
      overtoneHz: 1567.98,
      delaySec: 0.044,
      attackSec: 0.012,
      durationSec: 0.125,
      peakGain: 0.082,
    },
  ],
};

interface ChimeAudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
}

interface ChimeOscillatorLike {
  type: OscillatorType;
  frequency: ChimeAudioParamLike;
  connect(dest: unknown): unknown;
  start(when?: number): void;
  stop(when?: number): void;
  disconnect?(): void;
  onended?: ((...args: never[]) => unknown) | null;
}

interface ChimeGainLike {
  gain: ChimeAudioParamLike;
  connect(dest: unknown): unknown;
  disconnect?(): void;
}

interface ChimeBiquadFilterLike {
  type: BiquadFilterType;
  frequency: ChimeAudioParamLike;
  Q?: ChimeAudioParamLike;
  connect(dest: unknown): unknown;
  disconnect?(): void;
}

export interface ChimeAudioContextLike {
  readonly currentTime: number;
  readonly state: AudioContextState;
  readonly destination: unknown;
  resume?(): Promise<void>;
  createOscillator(): ChimeOscillatorLike;
  createGain(): ChimeGainLike;
  createBiquadFilter?(): ChimeBiquadFilterLike;
}

let sharedChimeCtx: AudioContext | null = null;

function getOrCreateSharedChimeContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedChimeCtx && sharedChimeCtx.state !== 'closed') {
    return sharedChimeCtx;
  }
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    sharedChimeCtx = new Ctor();
    return sharedChimeCtx;
  } catch {
    return null;
  }
}

function scheduleChimeSteps(ctx: ChimeAudioContextLike, steps: readonly ChimeToneStep[]): void {
  const baseTime = ctx.currentTime + 0.004;
  const master = ctx.createGain();
  master.gain.setValueAtTime(1.0, baseTime);

  const filter = ctx.createBiquadFilter ? ctx.createBiquadFilter() : null;
  if (filter) {
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3600, baseTime);
    if (filter.Q) {
      filter.Q.setValueAtTime(0.7, baseTime);
    }
    master.connect(filter);
    filter.connect(ctx.destination);
  } else {
    master.connect(ctx.destination);
  }

  let latestEnd = baseTime;
  for (const step of steps) {
    const t0 = baseTime + step.delaySec;
    const tAttack = t0 + step.attackSec;
    const tEnd = t0 + step.durationSec;
    if (tEnd > latestEnd) latestEnd = tEnd;

    // Warm fundamental sine
    const fundOsc = ctx.createOscillator();
    const fundGain = ctx.createGain();
    fundOsc.type = 'sine';
    fundOsc.frequency.setValueAtTime(step.frequencyHz, t0);
    fundGain.gain.setValueAtTime(0.0001, t0);
    fundGain.gain.linearRampToValueAtTime(step.peakGain, tAttack);
    fundGain.gain.exponentialRampToValueAtTime(0.0001, tEnd);
    fundOsc.connect(fundGain);
    fundGain.connect(master);
    fundOsc.start(t0);
    fundOsc.stop(tEnd + 0.015);
    fundOsc.onended = () => {
      try {
        fundOsc.disconnect?.();
        fundGain.disconnect?.();
      } catch {
        // Ignore teardown race
      }
    };

    // Subtle crystalline octave shimmer (18% amplitude, faster decay)
    const overOsc = ctx.createOscillator();
    const overGain = ctx.createGain();
    const overEnd = t0 + step.durationSec * 0.72;
    overOsc.type = 'sine';
    overOsc.frequency.setValueAtTime(step.overtoneHz, t0);
    overGain.gain.setValueAtTime(0.0001, t0);
    overGain.gain.linearRampToValueAtTime(step.peakGain * 0.18, tAttack);
    overGain.gain.exponentialRampToValueAtTime(0.0001, overEnd);
    overOsc.connect(overGain);
    overGain.connect(master);
    overOsc.start(t0);
    overOsc.stop(overEnd + 0.015);
    overOsc.onended = () => {
      try {
        overOsc.disconnect?.();
        overGain.disconnect?.();
      } catch {
        // Ignore teardown race
      }
    };
  }

  const cleanupDelayMs = Math.max(80, Math.ceil((latestEnd - baseTime) * 1000) + 60);
  if (typeof window !== 'undefined') {
    window.setTimeout(() => {
      try {
        master.disconnect?.();
        filter?.disconnect?.();
      } catch {
        // Ignore teardown race
      }
    }, cleanupDelayMs);
  }
}

export function playLiveVoiceChime(
  kind: LiveVoiceChimeKind,
  opts?: { audioCtx?: ChimeAudioContextLike | null },
): boolean {
  const ctx: ChimeAudioContextLike | null =
    opts?.audioCtx !== undefined ? opts.audioCtx : getOrCreateSharedChimeContext();
  if (!ctx || ctx.state === 'closed') return false;

  const steps = LIVE_VOICE_CHIME_PRESETS[kind];
  if (!steps || steps.length === 0) return false;

  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx
        .resume()
        .then(() => {
          if (ctx.state !== 'closed') {
            scheduleChimeSteps(ctx, steps);
          }
        })
        .catch(() => undefined);
      return true;
    }
    scheduleChimeSteps(ctx, steps);
    return true;
  } catch {
    return false;
  }
}
