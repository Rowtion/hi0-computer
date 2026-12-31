import type { FusionPanelTab } from '@hi0/protocol';
import type { LiveVoiceRuntimeState } from '../managed-agent/LiveVoiceRuntimeBridge';
import { createVoiceLevelChannel } from '../managed-agent/live-voice-preferences';
import type { ZeroOrbState } from '../managed-agent/ZeroSpiritOrb';

export const INITIAL_FUSION_VOICE_STATE: LiveVoiceRuntimeState = {
  active: false,
  status: 'idle',
  voiceLevelChannel: createVoiceLevelChannel(0),
  hasAssistantCaption: false,
  turnTranscript: null,
  error: null,
  errorCode: null,
  playbackBlocked: false,
  silentMode: false,
  recentToolCall: null,
  liveActivityPhase: 'idle',
  bootstrapSignal: {
    identitySavedAt: null,
    dawnAppliedAt: null,
    userInteractionCount: 0,
    assistantTurnCompletedCount: 0,
    micDeniedAt: null,
  },
};

export function resolveFusionOrbState(input: {
  configured: boolean;
  isRunning: boolean;
  hasError: boolean;
  needsYou: boolean;
  isComposing: boolean;
  isSpeaking: boolean;
  liveVoiceActive: boolean;
}): ZeroOrbState {
  if (input.needsYou) return 'needs_you';
  if (input.hasError) return 'error';
  if (input.isSpeaking) return 'speaking';
  if (input.isRunning) return 'acting';
  if (input.isComposing || input.liveVoiceActive) return 'composing';
  if (!input.configured) return 'dormant';
  return 'idle';
}

export function openFusionNativeWindow(opts: {
  kind: 'artifact' | 'browser' | 'wayland' | 'panel' | 'settings' | 'classic';
  windowId: string;
  title: string;
  urlPath: string;
  width?: number;
  height?: number;
  activeAiControl?: boolean;
}): void {
  const bridge = window.hi0Native?.fusion;
  if (bridge) {
    bridge.openWindow(opts);
    return;
  }
  window.open(opts.urlPath, '_blank', 'noopener');
}

export function openFusionHomeWindow(tab: FusionPanelTab = 'works'): void {
  const bridge = window.hi0Native?.fusion;
  if (bridge) {
    bridge.togglePanel(tab);
    return;
  }
  window.open(`/?fusion=panel&tab=${encodeURIComponent(tab)}`, '_blank', 'noopener');
}

export function openFusionSettingsWindow(): void {
  const bridge = window.hi0Native?.fusion;
  if (bridge) {
    bridge.openSettingsWindow();
    return;
  }
  window.open('/?fusion=settings', '_blank', 'noopener');
}

export function FusionTaskRingHalo({
  count,
  alertTone,
}: {
  count: number;
  alertTone: 'warning' | 'danger' | null;
}) {
  if (alertTone) {
    return (
      <svg className="hi0-fusion-task-halo" viewBox="0 0 74 74" aria-hidden="true">
        <circle
          cx="37"
          cy="37"
          r="33.5"
          fill="none"
          strokeWidth="2.4"
          strokeDasharray="192 20"
          strokeLinecap="round"
          className="hi0-fusion-task-halo__seg"
          data-seg={alertTone}
        />
      </svg>
    );
  }
  const clamped = Math.min(3, Math.max(0, count));
  if (clamped === 0) return null;
  const circumference = 2 * Math.PI * 33.5;
  const gap = clamped === 1 ? 26 : 12;
  const arcLen = Math.max(12, circumference / clamped - gap);

  return (
    <svg className="hi0-fusion-task-halo" viewBox="0 0 74 74" aria-hidden="true">
      {Array.from({ length: clamped }, (_, idx) => {
        const offset = -(idx * (circumference / clamped));
        return (
          <circle
            key={idx}
            cx="37"
            cy="37"
            r="33.5"
            fill="none"
            strokeWidth="2.2"
            strokeDasharray={`${arcLen.toFixed(1)} ${(circumference - arcLen).toFixed(1)}`}
            strokeDashoffset={offset.toFixed(1)}
            strokeLinecap="round"
            className="hi0-fusion-task-halo__seg"
            data-seg={String(idx + 1)}
          />
        );
      })}
    </svg>
  );
}
