import type { FusionNativeBridge, FusionOrbBoundsPayload, FusionPanelTab } from '@hi0/protocol';
import { useEffect, useState } from 'react';
import type { LiveVoiceRuntimeState } from '../managed-agent/LiveVoiceRuntimeBridge';
import { createVoiceLevelChannel } from '../managed-agent/live-voice-preferences';
import type { ZeroOrbState } from '../managed-agent/ZeroSpiritOrb';
import type { FusionDecisionCapsuleInput } from './FusionDecisionCapsule';

export function hasActiveDecisionCapsule(input: FusionDecisionCapsuleInput): boolean {
  return Boolean(
    input.budgetCheckpoint ||
      input.pendingDecisionCard ||
      input.needsHuman ||
      input.vaultSaveOffer ||
      input.dropError ||
      input.latestArtifact ||
      input.doneBeatTitle,
  );
}

export const FUSION_FOCUS_SESSION_STORAGE_KEY = 'hi0.fusion.focusSessionId';

type ExtendedFusionNativeBridge = FusionNativeBridge & {
  setOrbBounds: (payload: FusionOrbBoundsPayload & { immediate?: boolean }) => void;
  setVoiceActive?: (active: boolean) => void;
  focusOrbComposer?: () => void;
  blurOrbComposer?: () => void;
  startOrbCornerDrag?: () => void;
  startOrbDrag?: () => void;
};

export function getFusionBridge(): ExtendedFusionNativeBridge | undefined {
  return window.hi0Native?.fusion as ExtendedFusionNativeBridge | undefined;
}

export const INITIAL_FUSION_VOICE_STATE: LiveVoiceRuntimeState = {
  active: false,
  status: 'idle',
  voiceLevelChannel: createVoiceLevelChannel(0),
  hasAssistantCaption: false,
  assistantCaptionText: null,
  userCaptionText: null,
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

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Lightweight mount/unmount presence hook so frosted Fusion panels can play
 * an exit spring transition before detaching from the DOM (and shrinking NSPanel bounds).
 */
export function useAnimatedPresence(
  visible: boolean,
  exitMs = 200,
): { rendered: boolean; exiting: boolean } {
  const [rendered, setRendered] = useState(visible);
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    if (visible) {
      setRendered(true);
      setExiting(false);
      return;
    }
    if (!rendered) return;
    if (exitMs <= 0 || prefersReducedMotion()) {
      setExiting(false);
      setRendered(false);
      return;
    }
    setExiting(true);
    const timer = window.setTimeout(() => {
      setRendered(false);
      setExiting(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [exitMs, rendered, visible]);

  return { rendered, exiting };
}

export function decodeBase64ToFile(
  name: string,
  rawBase64: string,
  mimeType = 'application/octet-stream',
): File | null {
  try {
    const cleaned = rawBase64.includes(',') ? rawBase64.slice(rawBase64.indexOf(',') + 1) : rawBase64;
    const binary = atob(cleaned.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], name || 'dropped-file', {
      type: mimeType || 'application/octet-stream',
    });
  } catch {
    return null;
  }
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
