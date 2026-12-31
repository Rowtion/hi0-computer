/**
 * Thin compatibility re-export layer for Gemini Live transport modules under `./live/*`.
 * Preserves all upstream imports while decomposing the former 4,227-line monolith into
 * focused single-responsibility modules.
 */
export * from './live/live-voice-types.js';
export * from './live/live-transport-diagnostics.js';
export * from './live/live-transcript-sanitizer.js';
export * from './live/live-voice-prompts.js';
export * from './live/live-preconnect-pool.js';
export {
  isExplicitlyAddressedToZero,
  matchInstantListeningModeReflex,
} from './live/live-narration-guard.js';
export * from './live/gemini-live-transport.js';
