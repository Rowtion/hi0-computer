import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Eye,
  KeyRound,
  ShieldAlert,
  Wallet,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { Button, IconButton } from '../ui';
import type { FusionArtifactArrival } from './useFusionControlEvents';

/** Minimal local contract for pending Waiting-on-You approval cards (aligned with @hi0/protocol in Wave 2). */
export interface FusionWaitingDecisionCard {
  cardId: string;
  sessionId?: string;
  reason: string;
  title: string;
  summary: string;
  actionPreview?: string;
  budgetUsdSpent?: number;
  createdAt: number;
  expiresAt?: number;
}

/** Minimal redacted contract for Takeover -> Hi0 Vault credential save offer (never contains plaintext secrets). */
export interface TakeoverCredentialSaveOffer {
  offerId: string;
  origin: string;
  usernameHint: string;
  createdAt: number;
  expiresAt?: number;
}

/** Minimal local contract for task spend budget checkpoint pause capsule. */
export interface FusionBudgetCheckpoint {
  checkpointId: string;
  sessionId?: string;
  spentUsd: number;
  thresholdUsd: number;
  title?: string;
  summary?: string;
}

export interface FusionDecisionCapsuleInput {
  budgetCheckpoint: FusionBudgetCheckpoint | null;
  pendingDecisionCard: FusionWaitingDecisionCard | null;
  needsHuman: boolean;
  takeoverReason: string | null;
  vaultSaveOffer: TakeoverCredentialSaveOffer | null;
  dropError: string | null;
  latestArtifact: FusionArtifactArrival | null;
  doneBeatTitle: string | null;
}

interface FusionDecisionCapsuleProps extends FusionDecisionCapsuleInput {
  onRespondBudgetCheckpoint: (checkpoint: FusionBudgetCheckpoint, action: 'continue' | 'stop') => void;
  onRespondDecisionCard: (card: FusionWaitingDecisionCard, action: 'approve' | 'deny') => void;
  onOpenTakeoverView: () => void;
  onRespondVaultSaveOffer: (offer: TakeoverCredentialSaveOffer, action: 'save' | 'dismiss') => void;
  onDismissDropError: () => void;
  onOpenArtifact: (artifact: FusionArtifactArrival) => void;
  onDismissArtifact: () => void;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount)) return '$0';
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

/**
 * Actionable Dynamic Island capsule slots for Native Fusion:
 * - Budget checkpoint pause (Continue / Stop)
 * - Waiting-on-you approval cards (Approve / Deny + View)
 * - Human takeover alert (Take Over / View)
 * - Post-takeover Hi0 Vault save offer (Save / Dismiss)
 * - Drop upload error feedback (Dismiss)
 * - Newly published Artifact notification (Open + Dismiss)
 * - Brief 2.4s Done confirmation beat
 */
export function FusionDecisionCapsule({
  budgetCheckpoint,
  pendingDecisionCard,
  needsHuman,
  takeoverReason,
  vaultSaveOffer,
  dropError,
  latestArtifact,
  doneBeatTitle,
  onRespondBudgetCheckpoint,
  onRespondDecisionCard,
  onOpenTakeoverView,
  onRespondVaultSaveOffer,
  onDismissDropError,
  onOpenArtifact,
  onDismissArtifact,
}: FusionDecisionCapsuleProps) {
  const { t } = useI18n();

  if (budgetCheckpoint) {
    const title =
      budgetCheckpoint.title ||
      t('fusion.decision.budgetTitle', { amount: formatUsd(budgetCheckpoint.thresholdUsd) });
    const sub =
      budgetCheckpoint.summary ||
      t('fusion.decision.budgetSub', { spent: formatUsd(budgetCheckpoint.spentUsd) });
    return (
      <div className="hi0-fusion-decision" data-kind="budget" data-testid="fusion-decision-budget">
        <span className="hi0-fusion-decision__icon" data-tone="warning" aria-hidden="true">
          <Wallet size={14} />
        </span>
        <div className="hi0-fusion-island__text">
          <span className="hi0-fusion-island__label">{title}</span>
          <span className="hi0-fusion-island__sub">{sub}</span>
        </div>
        <div className="hi0-fusion-island__actions">
          <Button
            size="sm"
            variant="primary"
            onClick={() => onRespondBudgetCheckpoint(budgetCheckpoint, 'continue')}
          >
            {t('fusion.decision.budgetContinue')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onRespondBudgetCheckpoint(budgetCheckpoint, 'stop')}
          >
            {t('fusion.decision.budgetStop')}
          </Button>
        </div>
      </div>
    );
  }

  if (pendingDecisionCard) {
    return (
      <div className="hi0-fusion-decision" data-kind="approval" data-testid="fusion-decision-card">
        <span className="hi0-fusion-decision__icon" data-tone="warning" aria-hidden="true">
          <ShieldAlert size={14} />
        </span>
        <div className="hi0-fusion-island__text">
          <span className="hi0-fusion-island__label">
            {pendingDecisionCard.title || t('fusion.decision.waitingTitle')}
          </span>
          <span className="hi0-fusion-island__sub">
            {pendingDecisionCard.summary || t('fusion.decision.waitingSub')}
          </span>
        </div>
        <div className="hi0-fusion-island__actions">
          <Button
            size="sm"
            variant="primary"
            onClick={() => onRespondDecisionCard(pendingDecisionCard, 'approve')}
          >
            {t('fusion.decision.approve')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onRespondDecisionCard(pendingDecisionCard, 'deny')}
          >
            {t('fusion.decision.deny')}
          </Button>
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={t('fusion.decision.takeOverView')}
            title={t('fusion.decision.takeOverView')}
            onClick={onOpenTakeoverView}
          >
            <Eye size={13} aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    );
  }

  if (needsHuman) {
    return (
      <div className="hi0-fusion-decision" data-kind="takeover" data-testid="fusion-decision-takeover">
        <span className="hi0-fusion-decision__icon" data-tone="warning" aria-hidden="true">
          <ShieldAlert size={14} />
        </span>
        <div className="hi0-fusion-island__text">
          <span className="hi0-fusion-island__label">
            {takeoverReason || t('fusion.orb.needsHuman')}
          </span>
          <span className="hi0-fusion-island__sub">{t('fusion.decision.waitingSub')}</span>
        </div>
        <div className="hi0-fusion-island__actions">
          <Button size="sm" variant="primary" onClick={onOpenTakeoverView}>
            {t('fusion.decision.takeOverView')}
          </Button>
        </div>
      </div>
    );
  }

  if (vaultSaveOffer) {
    const sub = vaultSaveOffer.usernameHint
      ? `${vaultSaveOffer.origin} · ${vaultSaveOffer.usernameHint}`
      : vaultSaveOffer.origin;
    return (
      <div className="hi0-fusion-decision" data-kind="vault" data-testid="fusion-decision-vault">
        <span className="hi0-fusion-decision__icon" data-tone="accent" aria-hidden="true">
          <KeyRound size={14} />
        </span>
        <div className="hi0-fusion-island__text">
          <span className="hi0-fusion-island__label">{t('fusion.decision.vaultSaveTitle')}</span>
          <span className="hi0-fusion-island__sub">{sub}</span>
        </div>
        <div className="hi0-fusion-island__actions">
          <Button
            size="sm"
            variant="primary"
            onClick={() => onRespondVaultSaveOffer(vaultSaveOffer, 'save')}
          >
            {t('fusion.decision.vaultSaveAction')}
          </Button>
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={t('fusion.decision.dismiss')}
            title={t('fusion.decision.dismiss')}
            onClick={() => onRespondVaultSaveOffer(vaultSaveOffer, 'dismiss')}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    );
  }

  if (dropError) {
    return (
      <div className="hi0-fusion-decision" data-kind="error" data-testid="fusion-decision-drop-error">
        <span className="hi0-fusion-decision__icon" data-tone="danger" aria-hidden="true">
          <AlertCircle size={14} />
        </span>
        <div className="hi0-fusion-island__text">
          <span className="hi0-fusion-island__label">{t('fusion.orb.dropUploadFailed')}</span>
          <span className="hi0-fusion-island__sub">{dropError}</span>
        </div>
        <div className="hi0-fusion-island__actions">
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={t('fusion.decision.dismiss')}
            title={t('fusion.decision.dismiss')}
            onClick={onDismissDropError}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    );
  }

  if (latestArtifact) {
    return (
      <div className="hi0-fusion-decision" data-kind="artifact" data-testid="fusion-decision-artifact">
        <div className="hi0-fusion-island__text">
          <span className="hi0-fusion-island__label">
            {`${t('fusion.orb.artifactReady')} · ${latestArtifact.title}`}
          </span>
        </div>
        <div className="hi0-fusion-island__actions">
          <Button size="sm" variant="primary" onClick={() => onOpenArtifact(latestArtifact)}>
            <ArrowUpRight size={12} aria-hidden="true" />
            <span>{t('fusion.orb.openArtifact')}</span>
          </Button>
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={t('fusion.orb.dismissArtifact')}
            title={t('fusion.orb.dismissArtifact')}
            onClick={onDismissArtifact}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    );
  }

  if (doneBeatTitle) {
    return (
      <div className="hi0-fusion-decision" data-kind="done" data-testid="fusion-decision-done">
        <span className="hi0-fusion-decision__icon" data-tone="success" aria-hidden="true">
          <CheckCircle2 size={14} />
        </span>
        <div className="hi0-fusion-island__text">
          <span className="hi0-fusion-island__label">{t('fusion.orb.taskDone')}</span>
          <span className="hi0-fusion-island__sub">{doneBeatTitle}</span>
        </div>
      </div>
    );
  }

  return null;
}
