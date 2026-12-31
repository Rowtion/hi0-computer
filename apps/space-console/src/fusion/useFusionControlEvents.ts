import type { ControlState, HubServerEvent } from '@hi0/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { setLocale } from '../i18n';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { ReconnectingWebSocket } from '../lib/reconnecting-ws';
import { notifyArtifactsChanged } from '../artifacts/artifacts-list-store';
import type {
  FusionBudgetCheckpoint,
  FusionWaitingDecisionCard,
  TakeoverCredentialSaveOffer,
} from './FusionDecisionCapsule';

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
  pendingDecisionCard: FusionWaitingDecisionCard | null;
  clearPendingDecisionCard: () => void;
  vaultSaveOffer: TakeoverCredentialSaveOffer | null;
  clearVaultSaveOffer: () => void;
  budgetCheckpoint: FusionBudgetCheckpoint | null;
  clearBudgetCheckpoint: () => void;
}

function asNonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function asFiniteNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

/**
 * Shared real-time `/ws/control` subscription for Native Fusion windows.
 * Keeps `controlState`, human takeover alerts, AI activity summaries, theme/locale sync,
 * Personal Agent decision/vault/budget slots, and Artifact arrivals synchronized across windows.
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
  const [pendingDecisionCard, setPendingDecisionCard] = useState<FusionWaitingDecisionCard | null>(
    null,
  );
  const [vaultSaveOffer, setVaultSaveOffer] = useState<TakeoverCredentialSaveOffer | null>(null);
  const [budgetCheckpoint, setBudgetCheckpoint] = useState<FusionBudgetCheckpoint | null>(null);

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
          const eventType = String(msg.type ?? '');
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
            const summary = asNonEmptyString(msg.summary) ?? asNonEmptyString(msg.tool);
            setAgentActivity(summary);
          } else if (msg.type === 'action.result') {
            setAgentActivity(null);
          } else if (msg.type === 'takeover.requested') {
            setTakeoverReason(asNonEmptyString(msg.reason));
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
            const artifactId = asNonEmptyString(msg.artifactId) ?? '';
            if (msg.source === 'artifact' && artifactId) {
              notifyArtifactsChanged();
              const title = asNonEmptyString(msg.title) ?? artifactId;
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
          } else if (
            eventType === 'waiting_on_you.decision' ||
            eventType === 'trust.approval_requested'
          ) {
            const cardId = asNonEmptyString(msg.cardId) ?? asNonEmptyString(msg.id);
            if (!cardId) return;
            const reason = asNonEmptyString(msg.reason) ?? 'owner_confirmation';
            if (reason === 'budget_checkpoint') {
              setBudgetCheckpoint({
                checkpointId: cardId,
                sessionId: asNonEmptyString(msg.sessionId) ?? undefined,
                spentUsd: asFiniteNumber(msg.budgetUsdSpent) ?? asFiniteNumber(msg.spentUsd) ?? 5,
                thresholdUsd: asFiniteNumber(msg.thresholdUsd) ?? 5,
                title: asNonEmptyString(msg.title) ?? undefined,
                summary: asNonEmptyString(msg.summary) ?? undefined,
              });
              return;
            }
            setPendingDecisionCard({
              cardId,
              sessionId: asNonEmptyString(msg.sessionId) ?? undefined,
              reason,
              title: asNonEmptyString(msg.title) ?? '',
              summary: asNonEmptyString(msg.summary) ?? '',
              actionPreview: asNonEmptyString(msg.actionPreview) ?? undefined,
              budgetUsdSpent: asFiniteNumber(msg.budgetUsdSpent),
              createdAt: asFiniteNumber(msg.createdAt) ?? Date.now(),
              expiresAt: asFiniteNumber(msg.expiresAt),
            });
          } else if (
            eventType === 'waiting_on_you.resolved' ||
            eventType === 'trust.approval_resolved' ||
            eventType === 'decision.resolved'
          ) {
            const resolvedId = asNonEmptyString(msg.cardId) ?? asNonEmptyString(msg.id);
            setPendingDecisionCard((prev) =>
              prev && (!resolvedId || prev.cardId === resolvedId) ? null : prev,
            );
          } else if (
            eventType === 'vault.credential_save_offer' ||
            eventType === 'takeover.credential_save_offer'
          ) {
            const offerId = asNonEmptyString(msg.offerId);
            const origin = asNonEmptyString(msg.origin);
            if (!offerId || !origin) return;
            // Strictly redact to non-secret fields only
            setVaultSaveOffer({
              offerId,
              origin,
              usernameHint: asNonEmptyString(msg.usernameHint) ?? '',
              createdAt: asFiniteNumber(msg.createdAt) ?? Date.now(),
              expiresAt: asFiniteNumber(msg.expiresAt),
            });
          } else if (eventType === 'vault.credential_save_resolved') {
            const offerId = asNonEmptyString(msg.offerId);
            setVaultSaveOffer((prev) =>
              prev && (!offerId || prev.offerId === offerId) ? null : prev,
            );
          } else if (eventType === 'budget.checkpoint_paused') {
            const checkpointId =
              asNonEmptyString(msg.checkpointId) ?? asNonEmptyString(msg.cardId) ?? `budget-${Date.now()}`;
            setBudgetCheckpoint({
              checkpointId,
              sessionId: asNonEmptyString(msg.sessionId) ?? undefined,
              spentUsd: asFiniteNumber(msg.spentUsd) ?? asFiniteNumber(msg.budgetUsdSpent) ?? 5,
              thresholdUsd: asFiniteNumber(msg.thresholdUsd) ?? 5,
              title: asNonEmptyString(msg.title) ?? undefined,
              summary: asNonEmptyString(msg.summary) ?? undefined,
            });
          } else if (eventType === 'budget.checkpoint_resolved') {
            const checkpointId = asNonEmptyString(msg.checkpointId) ?? asNonEmptyString(msg.cardId);
            setBudgetCheckpoint((prev) =>
              prev && (!checkpointId || prev.checkpointId === checkpointId) ? null : prev,
            );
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
  const clearPendingDecisionCard = useCallback(() => setPendingDecisionCard(null), []);
  const clearVaultSaveOffer = useCallback(() => setVaultSaveOffer(null), []);
  const clearBudgetCheckpoint = useCallback(() => setBudgetCheckpoint(null), []);

  return {
    connected,
    controlState,
    controlLocked,
    takeoverReason,
    agentActivity,
    latestArtifact,
    clearLatestArtifact,
    pendingDecisionCard,
    clearPendingDecisionCard,
    vaultSaveOffer,
    clearVaultSaveOffer,
    budgetCheckpoint,
    clearBudgetCheckpoint,
  };
}
