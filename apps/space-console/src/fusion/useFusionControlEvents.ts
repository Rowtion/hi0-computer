import type { ControlState, HubServerEvent } from '@hi0/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { setLocale } from '../i18n';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { ReconnectingWebSocket } from '../lib/reconnecting-ws';
import { notifyArtifactsChanged } from '../artifacts/artifacts-list-store';

export interface FusionArtifactArrival {
  artifactId: string;
  title: string;
  previewUrl: string | null;
  receivedAt: number;
}

export interface FusionControlSnapshot {
  connected: boolean;
  controlState: ControlState;
  controlLocked: boolean;
  takeoverReason: string | null;
  agentActivity: string | null;
  latestArtifact: FusionArtifactArrival | null;
  clearLatestArtifact: () => void;
}

/**
 * Shared real-time `/ws/control` subscription for Native Fusion windows.
 * Keeps `controlState`, human takeover alerts, AI activity summaries, theme/locale sync,
 * and newly published Artifact arrivals synchronized across every native window.
 */
export function useFusionControlEvents(options?: {
  clientId?: string;
  onArtifactPublished?: (artifact: FusionArtifactArrival) => void;
  onOpenSettingsRequested?: () => void;
}): FusionControlSnapshot {
  const [connected, setConnected] = useState(false);
  const [controlState, setControlState] = useState<ControlState>('AGENT_CONTROL');
  const [controlLocked, setControlLocked] = useState(false);
  const [takeoverReason, setTakeoverReason] = useState<string | null>(null);
  const [agentActivity, setAgentActivity] = useState<string | null>(null);
  const [latestArtifact, setLatestArtifact] = useState<FusionArtifactArrival | null>(null);

  const clientId = options?.clientId ?? 'fusion-client';
  const onArtifactPublishedRef = useRef(options?.onArtifactPublished);
  const onOpenSettingsRequestedRef = useRef(options?.onOpenSettingsRequested);
  onArtifactPublishedRef.current = options?.onArtifactPublished;
  onOpenSettingsRequestedRef.current = options?.onOpenSettingsRequested;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let cancelled = false;

    const ws = new ReconnectingWebSocket({
      url: () => {
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        return appendViewerTokenToUrl(
          `${protocol}://${window.location.host}/ws/control?clientId=${encodeURIComponent(clientId)}`,
        );
      },
      onOpen: () => {
        if (!cancelled) setConnected(true);
      },
      onClose: () => {
        if (!cancelled) setConnected(false);
      },
      onMessage: (event) => {
        if (cancelled) return;
        try {
          const msg = JSON.parse(String(event.data)) as HubServerEvent & Record<string, unknown>;
          if (msg.type === 'session.state') {
            setControlState(msg.state);
            setControlLocked(Boolean(msg.locked));
            if (msg.state !== 'AWAITING_HUMAN') {
              setTakeoverReason(null);
            } else if (msg.takeover?.reason) {
              setTakeoverReason(msg.takeover.reason);
            }
            if (msg.state !== 'AGENT_CONTROL') {
              setAgentActivity(null);
            }
          } else if (msg.type === 'action.intent') {
            const summary = typeof msg.summary === 'string' && msg.summary.trim()
              ? msg.summary.trim()
              : typeof msg.tool === 'string'
                ? msg.tool
                : null;
            setAgentActivity(summary);
          } else if (msg.type === 'action.result') {
            setAgentActivity(null);
          } else if (msg.type === 'takeover.requested') {
            setTakeoverReason(typeof msg.reason === 'string' ? msg.reason : null);
          } else if (msg.type === 'theme.changed') {
            const theme = msg.theme === 'light' || msg.theme === 'dark' ? msg.theme : null;
            if (theme) {
              document.documentElement.dataset.theme = theme;
              document.documentElement.dataset.hi0Theme = theme;
              document.documentElement.style.colorScheme = theme;
            }
          } else if (msg.type === 'locale.changed') {
            if (msg.locale === 'zh-Hans' || msg.locale === 'en') {
              void setLocale(msg.locale, { persist: false, syncStorage: false });
            }
          } else if (msg.type === 'ui.open_settings') {
            onOpenSettingsRequestedRef.current?.();
          } else if (msg.type === 'ui.spatial_deliverable') {
            const artifactId = typeof msg.artifactId === 'string' ? msg.artifactId.trim() : '';
            if (msg.source === 'artifact' && artifactId) {
              notifyArtifactsChanged();
              const title =
                typeof msg.title === 'string' && msg.title.trim() ? msg.title.trim() : artifactId;
              const previewUrl = typeof msg.previewUrl === 'string' ? msg.previewUrl : null;
              const arrival: FusionArtifactArrival = {
                artifactId,
                title,
                previewUrl,
                receivedAt: Date.now(),
              };
              setLatestArtifact(arrival);
              onArtifactPublishedRef.current?.(arrival);
            }
          }
        } catch {
          // Ignore malformed control frames
        }
      },
    });
    ws.start();
    return () => {
      cancelled = true;
      ws.dispose();
    };
  }, [clientId]);

  const clearLatestArtifact = useCallback(() => setLatestArtifact(null), []);

  return {
    connected,
    controlState,
    controlLocked,
    takeoverReason,
    agentActivity,
    latestArtifact,
    clearLatestArtifact,
  };
}
