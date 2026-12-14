import type { ControlState } from '@hi0/protocol';

export function isHandoffVisible(controlState: ControlState): boolean {
  return controlState === 'AWAITING_HUMAN';
}

export function resolveHandoffTargetApp(fallbackApp = 'chromium'): string {
  return fallbackApp;
}
