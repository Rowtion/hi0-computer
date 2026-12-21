/**
 * Tactile felt-glass harmonic chime synthesizer for Live Duplex Voice activation & deactivation.
 *
 * Acoustic design:
 * - Warm mid-register harmonic voicing (D4 / A4 / E5) instead of harsh high-pitched notification beeps.
 * - Subtle 16ms organic pitch micro-glide + twin gently detuned voices (±3 cents) + dynamic
 *   low-pass warmth sweep (2100 Hz -> 850 Hz) so it sounds like a soft felt mallet on frosted glass.
 * - Runs on its own isolated UI AudioContext (never touching the duplex mic/playback AudioContext
 *   or speaker RMS analyser) and finishes cleanly in <= 260ms at gentle gain (<= 0.11) so macOS
 *   CoreAudio VoiceProcessingIO AEC never clips the user's opening syllables.
 */

export type LiveVoiceChimeKind = 'start' | 'stop';

export interface ChimeToneStep {
  readonly frequencyHz: number;
  readonly glideFromRatio: number;
  readonly overtoneHz: number;
  readonly delaySec: number;
  readonly attackSec: number;
  readonly durationSec: number;
  readonly peakGain: number;
}

export const LIVE_VOICE_CHIME_PRESETS: Readonly<Record<LiveVoiceChimeKind, readonly ChimeToneStep[]>> = {
  // Warm blooming open-fifth / sus2 glass swell (D4 + A4 -> E5): refined, tactile, never shrill (~250ms)
  start: [
    {
      frequencyHz: 293.66, // D4 warm body
      glideFromRatio: 0.978,
      overtoneHz: 587.33, // D5 soft octave
      delaySec: 0,
      attackSec: 0.018,
      durationSec: 0.195,
      peakGain: 0.088,
    },
    {
      frequencyHz: 440.0, // A4 fifth bloom
      glideFromRatio: 0.985,
      overtoneHz: 880.0, // A5 gentle shimmer
      delaySec: 0.028,
      attackSec: 0.016,
      durationSec: 0.205,
      peakGain: 0.095,
    },
    {
      frequencyHz: 659.25, // E5 airy glass fifth-above-fifth sparkle
      glideFromRatio: 0.988,
      overtoneHz: 1318.5, // E6 delicate air
      delaySec: 0.064,
      attackSec: 0.015,
      durationSec: 0.185,
      peakGain: 0.072,
    },
  ],
  // Velvet settling cadence (E5 -> A4) with soft muted decay (~175ms)
  stop: [
    {
      frequencyHz: 659.25,
      glideFromRatio: 1.006,
      overtoneHz: 1318.5,
      delaySec: 0,
      attackSec: 0.014,
      durationSec: 0.11,
      peakGain: 0.056,
    },
    {
      frequencyHz: 440.0,
      glideFromRatio: 1.012,
      overtoneHz: 880.0,
      delaySec: 0.042,
      attackSec: 0.016,
      durationSec: 0.135,
      peakGain: 0.064,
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
  detune?: ChimeAudioParamLike;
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

function scheduleChimeSteps(
  ctx: ChimeAudioContextLike,
  kind: LiveVoiceChimeKind,
  steps: readonly ChimeToneStep[],
): void {
  const baseTime = ctx.currentTime + 0.004;
  const master = ctx.createGain();
  master.gain.setValueAtTime(1.0, baseTime);

  const filter = ctx.createBiquadFilter ? ctx.createBiquadFilter() : null;
  if (filter) {
    filter.type = 'lowpass';
    const startCut = kind === 'start' ? 2350 : 1450;
    const endCut = kind === 'start' ? 920 : 580;
    filter.frequency.setValueAtTime(startCut, baseTime);
    filter.frequency.exponentialRampToValueAtTime(endCut, baseTime + 0.24);
    if (filter.Q) {
      filter.Q.setValueAtTime(0.65, baseTime);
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

    // Twin subtly detuned warm sine voices (±3 cents) for lush felt-glass resonance
    for (const detuneCents of [-3, 3]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(step.frequencyHz * step.glideFromRatio, t0);
      osc.frequency.exponentialRampToValueAtTime(step.frequencyHz, t0 + 0.022);
      if (osc.detune) {
        osc.detune.setValueAtTime(detuneCents, t0);
      }
      const voicePeak = step.peakGain * 0.52;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(voicePeak, tAttack);
      gain.gain.exponentialRampToValueAtTime(0.0001, tEnd);
      osc.connect(gain);
      gain.connect(master);
      osc.start(t0);
      osc.stop(tEnd + 0.018);
      osc.onended = () => {
        try {
          osc.disconnect?.();
          gain.disconnect?.();
        } catch {
          // Ignore teardown race
        }
      };
    }

    // Soft glass harmonic shimmer (14% amplitude, faster velvet decay)
    const shimmerOsc = ctx.createOscillator();
    const shimmerGain = ctx.createGain();
    const shimmerEnd = t0 + step.durationSec * 0.64;
    shimmerOsc.type = 'triangle';
    shimmerOsc.frequency.setValueAtTime(step.overtoneHz, t0);
    shimmerGain.gain.setValueAtTime(0.0001, t0);
    shimmerGain.gain.linearRampToValueAtTime(step.peakGain * 0.11, tAttack);
    shimmerGain.gain.exponentialRampToValueAtTime(0.0001, shimmerEnd);
    shimmerOsc.connect(shimmerGain);
    shimmerGain.connect(master);
    shimmerOsc.start(t0);
    shimmerOsc.stop(shimmerEnd + 0.015);
    shimmerOsc.onended = () => {
      try {
        shimmerOsc.disconnect?.();
        shimmerGain.disconnect?.();
      } catch {
        // Ignore teardown race
      }
    };
  }

  const cleanupDelayMs = Math.max(90, Math.ceil((latestEnd - baseTime) * 1000) + 70);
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
            scheduleChimeSteps(ctx, kind, steps);
          }
        })
        .catch(() => undefined);
      return true;
    }
    scheduleChimeSteps(ctx, kind, steps);
    return true;
  } catch {
    return false;
  }
}
