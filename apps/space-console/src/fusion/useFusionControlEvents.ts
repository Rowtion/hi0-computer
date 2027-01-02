import {
  isTrustAskReason,
  normalizeSpendBudgetStatus,
  TAKEOVER_CREDENTIAL_OFFER_TTL_MS,
  WAITING_ON_YOU_ACTION_KINDS,
  type ControlState,
  type HubServerEvent,
  type SpendBudgetStatusDto,
  type TakeoverCredentialSaveOfferDto,
  type WaitingOnYouActionKind,
  type WaitingOnYouDecisionCardDto,
} from '@hi0/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { setLocale } from '../i18n';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { ReconnectingWebSocket } from '../lib/reconnecting-ws';
import { notifyArtifactsChanged } from '../artifacts/artifacts-list-store';
import { syncCustomWallpaper, syncServerWallpaperState } from '../wallpapers';
import type { FusionBudgetCheckpoint } from './FusionDecisionCapsule';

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
  pendingDecisionCard: WaitingOnYouDecisionCardDto | null;
  clearPendingDecisionCard: () => void;
  vaultSaveOffer: TakeoverCredentialSaveOfferDto | null;
  clearVaultSaveOffer: () => void;
  budgetCheckpoint: FusionBudgetCheckpoint | null;
  clearBudgetCheckpoint: () => void;
  budgetStatus: SpendBudgetStatusDto | null;
  desktopRevision: number;
}

const VALID_ACTION_SET: ReadonlySet<string> = new Set(WAITING_ON_YOU_ACTION_KINDS);

function asNonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function asFiniteNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function parseDecisionCardPayload(raw: Record<string, unknown>): WaitingOnYouDecisionCardDto | null {
  const source = asRecord(raw.card) ?? raw;
  const cardId = asNonEmptyString(source.cardId) ?? asNonEmptyString(source.id);
  if (!cardId) return null;
  const rawReason = asNonEmptyString(source.reason);
  const reason = rawReason && isTrustAskReason(rawReason) ? rawReason : 'owner_commitment';
  const rawActions = Array.isArray(source.actions)
    ? source.actions.filter((a): a is WaitingOnYouActionKind => typeof a === 'string' && VALID_ACTION_SET.has(a))
    : [];
  const actions: WaitingOnYouActionKind[] = rawActions.length > 0 ? rawActions : ['approve', 'deny'];
  const createdAt = asFiniteNumber(source.createdAt) ?? Date.now();
  const expiresAt = asFiniteNumber(source.expiresAt);
  const budgetUsdSpent = asFiniteNumber(source.budgetUsdSpent);
  return {
    cardId,
    sessionId: asNonEmptyString(source.sessionId) ?? 'fusion-main',
    reason,
    title: asNonEmptyString(source.title) ?? '',
    summary: asNonEmptyString(source.summary) ?? '',
    actionPreview: asNonEmptyString(source.actionPreview) ?? asNonEmptyString(source.summary) ?? cardId,
    actions,
    createdAt,
    ...(expiresAt !== undefined && expiresAt > createdAt ? { expiresAt } : {}),
    ...(budgetUsdSpent !== undefined ? { budgetUsdSpent } : {}),
  };
}

function parseVaultSaveOfferPayload(raw: Record<string, unknown>): TakeoverCredentialSaveOfferDto | null {
  const source = asRecord(raw.offer) ?? raw;
  const offerId = asNonEmptyString(source.offerId);
  const origin = asNonEmptyString(source.origin);
  if (!offerId || !origin) return null;
  const createdAt = asFiniteNumber(source.createdAt) ?? Date.now();
  const rawExpires = asFiniteNumber(source.expiresAt);
  const expiresAt =
    rawExpires !== undefined && rawExpires > createdAt
      ? Math.min(rawExpires, createdAt + TAKEOVER_CREDENTIAL_OFFER_TTL_MS)
      : createdAt + TAKEOVER_CREDENTIAL_OFFER_TTL_MS;
  // Strictly redacted DTO fields only — never copies password, TOTP, CVV, or raw secrets.
  return {
    offerId,
    origin,
    usernameHint: asNonEmptyString(source.usernameHint) ?? '*',
    createdAt,
    expiresAt,
  };
}

/**
 * Shared real-time `/ws/control` subscription for Native Fusion windows.
 * Synchronizes `controlState`, takeover alerts, AI activity summaries, theme/locale sync,
 * protocol-aligned Personal Agent decision/vault/budget slots, and Artifact arrivals.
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
  const [pendingDecisionCard, setPendingDecisionCard] = useState<WaitingOnYouDecisionCardDto | null>(null);
  const [vaultSaveOffer, setVaultSaveOffer] = useState<TakeoverCredentialSaveOfferDto | null>(null);
  const [budgetCheckpoint, setBudgetCheckpoint] = useState<FusionBudgetCheckpoint | null>(null);
  const [budgetStatus, setBudgetStatus] = useState<SpendBudgetStatusDto | null>(null);
  const [desktopRevision, setDesktopRevision] = useState(0);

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
            if (msg.state !== 'AGENT_CONTROL') setAgentActivity(null);
          } else if (msg.type === 'action.intent') {
            setAgentActivity(asNonEmptyString(msg.summary) ?? asNonEmptyString(msg.tool));
          } else if (msg.type === 'action.result') {
            setAgentActivity(null);
          } else if (msg.type === 'takeover.requested') {
            setTakeoverReason(asNonEmptyString(msg.reason));
          } else if (msg.type === 'desktop.theme_updated') {
            setDesktopRevision((prev) => prev + 1);
          } else if (msg.type === 'wallpaper.changed') {
            const resolvedUrl = msg.url ? appendViewerTokenToUrl(msg.url) : null;
            syncCustomWallpaper(msg.hasCustom ? resolvedUrl : null);
            syncServerWallpaperState(msg.state ?? null);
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
              const arrival: FusionArtifactArrival = {
                artifactId,
                title: asNonEmptyString(msg.title) ?? artifactId,
                previewUrl: typeof msg.previewUrl === 'string' ? msg.previewUrl : null,
                receivedAt: Date.now(),
              };
              setLatestArtifact(arrival);
              onArtifactPublishedRef.current?.(arrival);
            }
          } else if (
            eventType === 'personal.decision_card' ||
            eventType === 'waiting_on_you.decision' ||
            eventType === 'trust.approval_requested'
          ) {
            const card = parseDecisionCardPayload(msg);
            if (!card) return;
            if (card.reason === 'budget_checkpoint') {
              const rawBudget = asRecord(msg.budget);
              const budget = rawBudget ? normalizeSpendBudgetStatus(rawBudget as Partial<SpendBudgetStatusDto>) : undefined;
              if (budget) setBudgetStatus(budget);
              setBudgetCheckpoint({
                checkpointId: card.cardId,
                sessionId: card.sessionId,
                spentUsd: card.budgetUsdSpent ?? asFiniteNumber(msg.spentUsd) ?? budget?.monthlySpentUsd ?? 5,
                thresholdUsd: asFiniteNumber(msg.thresholdUsd) ?? budget?.taskCheckpointUsd ?? 5,
                budget,
                title: card.title || undefined,
                summary: card.summary || undefined,
              });
              return;
            }
            setPendingDecisionCard(card);
          } else if (
            eventType === 'personal.decision_resolved' ||
            eventType === 'waiting_on_you.resolved' ||
            eventType === 'trust.approval_resolved' ||
            eventType === 'decision.resolved'
          ) {
            const resolvedId = asNonEmptyString(msg.cardId) ?? asNonEmptyString(msg.id);
            setPendingDecisionCard((prev) => (prev && (!resolvedId || prev.cardId === resolvedId) ? null : prev));
            setBudgetCheckpoint((prev) => (prev && (!resolvedId || prev.checkpointId === resolvedId) ? null : prev));
          } else if (
            eventType === 'personal.vault_save_offer' ||
            eventType === 'vault.credential_save_offer' ||
            eventType === 'takeover.credential_save_offer'
          ) {
            const offer = parseVaultSaveOfferPayload(msg);
            if (offer) setVaultSaveOffer(offer);
          } else if (
            eventType === 'personal.vault_offer_resolved' ||
            eventType === 'vault.credential_save_resolved'
          ) {
            const offerId = asNonEmptyString(msg.offerId);
            setVaultSaveOffer((prev) => (prev && (!offerId || prev.offerId === offerId) ? null : prev));
          } else if (
            eventType === 'personal.budget_checkpoint' ||
            eventType === 'budget.checkpoint_paused'
          ) {
            const card = parseDecisionCardPayload(msg);
            const rawBudget = asRecord(msg.budget);
            const budget = rawBudget ? normalizeSpendBudgetStatus(rawBudget as Partial<SpendBudgetStatusDto>) : undefined;
            if (budget) setBudgetStatus(budget);
            const checkpointId =
              asNonEmptyString(msg.checkpointId) ?? card?.cardId ?? asNonEmptyString(msg.cardId) ?? `budget-${Date.now()}`;
            setBudgetCheckpoint({
              checkpointId,
              sessionId: asNonEmptyString(msg.sessionId) ?? card?.sessionId,
              spentUsd: asFiniteNumber(msg.spentUsd) ?? card?.budgetUsdSpent ?? budget?.monthlySpentUsd ?? 5,
              thresholdUsd: asFiniteNumber(msg.thresholdUsd) ?? budget?.taskCheckpointUsd ?? 5,
              budget,
              title: asNonEmptyString(msg.title) ?? (card?.title || undefined),
              summary: asNonEmptyString(msg.summary) ?? (card?.summary || undefined),
            });
          } else if (
            eventType === 'personal.budget_updated' ||
            eventType === 'budget.checkpoint_resolved'
          ) {
            const rawBudget = asRecord(msg.budget);
            if (rawBudget) setBudgetStatus(normalizeSpendBudgetStatus(rawBudget as Partial<SpendBudgetStatusDto>));
            if (eventType === 'budget.checkpoint_resolved') {
              const checkpointId = asNonEmptyString(msg.checkpointId) ?? asNonEmptyString(msg.cardId);
              setBudgetCheckpoint((prev) => (prev && (!checkpointId || prev.checkpointId === checkpointId) ? null : prev));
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
    budgetStatus,
    desktopRevision,
  };
}
