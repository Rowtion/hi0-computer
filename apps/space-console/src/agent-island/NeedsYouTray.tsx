import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronUp, Hand, LockOpen, ShieldAlert, Wrench, X } from 'lucide-react';
import { ClarifyingQuestionForm } from '../components/ClarifyingQuestionForm';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { normalizeMutationOutcome } from '../lib/hub-mutation';
import {
  buildApprovalTechnicalDetails,
  formatApprovalPreview,
  formatApprovalPreviewLines,
  formatConnectorActionTitle,
  formatConnectorName,
} from '../lib/human-copy';
import { isTrustedPhysicalEvent } from '../lib/trusted-event';
import type { ManagedQuestionRequest } from '../managed-agent/types';
import type { BlockedAgentNotice } from '../types/activity';
import { Alert, Badge, Button, useLiveAnnouncer } from '../ui';
import { RollingNumber } from './MotionPrimitives';
import {
  countNeedsYouDecisions,
  type NeedsYouApprovalItem,
} from './needs-you-count';

export { countNeedsYouDecisions, isTrustedPhysicalEvent, type NeedsYouApprovalItem };

export interface NeedsYouTrayProps {
  pendingQuestion?: ManagedQuestionRequest | null;
  onAnswerQuestion?: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
  ) => Promise<unknown> | void;
  awaitingHuman?: boolean;
  takeoverReason?: string | null;
  onHandback?: () => void;
  paused?: boolean;
  onResumeAgent?: () => Promise<unknown> | void;
  blockedNotice?: BlockedAgentNotice | null;
  controlLocked?: boolean;
  onResolveBlockedNotice?: () => void;
  onDismissBlocked?: () => void;
  blockedEgressDomain?: string | null;
  allowingDomain?: boolean;
  onAllowDomain?: (domain: string) => void;
  onDismissDomain?: (domain: string) => void;
  onOpenNetworkSettings?: () => void;
  pendingApprovals?: readonly NeedsYouApprovalItem[];
  decidingApprovalId?: string | null;
  onDecideApproval?: (
    id: string,
    decision: 'approve' | 'deny',
  ) => Promise<unknown> | void;
  onCollapse?: () => void;
}

export function NeedsYouTray({
  pendingQuestion = null,
  onAnswerQuestion,
  awaitingHuman = false,
  takeoverReason = null,
  onHandback,
  paused = false,
  onResumeAgent,
  blockedNotice = null,
  controlLocked = false,
  onResolveBlockedNotice,
  onDismissBlocked,
  blockedEgressDomain = null,
  allowingDomain = false,
  onAllowDomain,
  onDismissDomain,
  onOpenNetworkSettings,
  pendingApprovals = [],
  decidingApprovalId = null,
  onDecideApproval,
  onCollapse,
}: NeedsYouTrayProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [resumingAgent, setResumingAgent] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [localDecidingApprovalId, setLocalDecidingApprovalId] = useState<string | null>(null);
  const [approvalErrors, setApprovalErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!paused) {
      setResumingAgent(false);
      setResumeError(null);
    }
  }, [paused]);

  const announcedQuestionIdRef = useRef<string | null>(null);
  const announcedApprovalIdsRef = useRef<Set<string>>(new Set());
  const prevAwaitingHumanRef = useRef(false);
  const prevPausedRef = useRef(false);
  const announcedBlockedNoticeKeyRef = useRef<string | null>(null);
  const prevBlockedDomainRef = useRef<string | null>(null);

  useEffect(() => {
    const reqId = pendingQuestion?.requestId ?? null;
    if (!reqId) {
      announcedQuestionIdRef.current = null;
      return;
    }
    if (announcedQuestionIdRef.current === reqId) return;
    announcedQuestionIdRef.current = reqId;
    const firstQuestion = pendingQuestion?.questions?.[0]?.question?.trim();
    const message = firstQuestion
      ? `${t('drawer.needsYou.title')}: ${firstQuestion}`
      : t('managed.question.cardAria');
    announce(message, {
      politeness: 'assertive',
      dedupeKey: `needs-you:question:${reqId}`,
      throttleMs: 2000,
    });
  }, [announce, pendingQuestion, t]);

  useEffect(() => {
    const activeIds = new Set(pendingApprovals.map((item) => item.id));
    for (const prevId of Array.from(announcedApprovalIdsRef.current)) {
      if (!activeIds.has(prevId)) {
        announcedApprovalIdsRef.current.delete(prevId);
      }
    }
    for (const item of pendingApprovals) {
      if (announcedApprovalIdsRef.current.has(item.id)) continue;
      announcedApprovalIdsRef.current.add(item.id);
      const actionTitle = formatConnectorActionTitle(item, locale);
      const connectorLabel = formatConnectorName(item.connector, locale);
      const preview = formatApprovalPreview(item, locale);
      const summary = preview
        ? `${connectorLabel} ${actionTitle}: ${preview}`
        : `${connectorLabel} ${actionTitle}`;
      announce(`${t('drawer.needsYou.title')}: ${summary}`, {
        politeness: 'assertive',
        dedupeKey: `needs-you:approval:${item.id}`,
        throttleMs: 2000,
      });
    }
  }, [announce, locale, pendingApprovals, t]);

  useEffect(() => {
    if (awaitingHuman && !prevAwaitingHumanRef.current) {
      const message = takeoverReason?.trim()
        ? `${t('desktop.control.awaitingHuman')}: ${takeoverReason.trim()}`
        : t('desktop.control.awaitingHuman');
      announce(message, {
        politeness: 'assertive',
        dedupeKey: 'needs-you:takeover',
        throttleMs: 2000,
      });
    }
    prevAwaitingHumanRef.current = awaitingHuman;
  }, [announce, awaitingHuman, takeoverReason, t]);

  useEffect(() => {
    if (paused && !prevPausedRef.current) {
      announce(t('drawer.state.pausedBanner'), {
        politeness: 'assertive',
        dedupeKey: 'needs-you:paused',
        throttleMs: 2000,
      });
    }
    prevPausedRef.current = paused;
  }, [announce, paused, t]);

  useEffect(() => {
    if (!blockedNotice) {
      announcedBlockedNoticeKeyRef.current = null;
      return;
    }
    const summary = formatActivitySummary(blockedNotice, locale);
    const key = `${blockedNotice.actionId}:${summary}`;
    if (announcedBlockedNoticeKeyRef.current === key) return;
    announcedBlockedNoticeKeyRef.current = key;
    announce(t('drawer.requestSummary', { summary }), {
      politeness: 'assertive',
      dedupeKey: `needs-you:blocked-notice:${blockedNotice.actionId}`,
      throttleMs: 2000,
    });
  }, [announce, blockedNotice, locale, t]);

  useEffect(() => {
    if (blockedEgressDomain && blockedEgressDomain !== prevBlockedDomainRef.current) {
      announce(t('drawer.state.blockedDomain', { domain: blockedEgressDomain }), {
        politeness: 'assertive',
        dedupeKey: `needs-you:egress:${blockedEgressDomain}`,
        throttleMs: 2000,
      });
    }
    prevBlockedDomainRef.current = blockedEgressDomain;
  }, [announce, blockedEgressDomain, t]);

  const totalCount = countNeedsYouDecisions({
    pendingQuestion,
    awaitingHuman,
    paused,
    blockedNotice,
    blockedEgressDomain,
    pendingApprovals,
  });

  const effectiveDecidingApprovalId = decidingApprovalId ?? localDecidingApprovalId;

  const resumeAgentTrusted = async (ev: React.MouseEvent) => {
    if (!isTrustedPhysicalEvent(ev) || !onResumeAgent || resumingAgent) {
      return;
    }
    setResumingAgent(true);
    setResumeError(null);
    const fallbackError = t('feedback.agentControlFailed');
    try {
      const result = await Promise.resolve(onResumeAgent());
      const outcome = normalizeMutationOutcome(result, fallbackError);
      if (!outcome.ok) {
        setResumeError(outcome.error);
      }
    } catch (err) {
      const msg = err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : '';
      setResumeError(msg || fallbackError);
    } finally {
      setResumingAgent(false);
    }
  };

  const decideApprovalTrusted = async (
    ev: React.MouseEvent,
    id: string,
    decision: 'approve' | 'deny',
  ) => {
    if (!isTrustedPhysicalEvent(ev) || !onDecideApproval || effectiveDecidingApprovalId) {
      return;
    }
    setLocalDecidingApprovalId(id);
    setApprovalErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    const fallbackError = t('drawer.needsYou.approvalError');
    try {
      const result = await Promise.resolve(onDecideApproval(id, decision));
      const outcome = normalizeMutationOutcome(result, fallbackError);
      if (!outcome.ok) {
        setApprovalErrors((prev) => ({ ...prev, [id]: outcome.error }));
      }
    } catch (err) {
      const msg = err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : '';
      setApprovalErrors((prev) => ({ ...prev, [id]: msg || fallbackError }));
    } finally {
      setLocalDecidingApprovalId(null);
    }
  };

  return (
    <div className="hi0-di-needs-you" data-needs-you-count={totalCount}>
      <div className="hi0-di-needs-you__header">
        <div className="hi0-di-needs-you__title-row">
          <span className="hi0-di-status-dot" data-tone="amber" aria-hidden="true" />
          <strong className="hi0-di-needs-you__title">{t('drawer.needsYou.title')}</strong>
          <span className="hi0-di-lock-pill__badge">
            <RollingNumber value={String(totalCount)} />
          </span>
        </div>
        {onCollapse ? (
          <button
            type="button"
            className="hi0-di-micro-btn"
            aria-label={t('drawer.needsYou.collapseAria')}
            title={t('drawer.needsYou.collapseAria')}
            onClick={(ev) => {
              if (!isTrustedPhysicalEvent(ev)) return;
              onCollapse();
            }}
          >
            <ChevronUp size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="hi0-di-needs-you__cards">
        {/* 1. Structured Agent Clarifying Question (`ask_user_questions`) */}
        {pendingQuestion ? (
          <ClarifyingQuestionForm
            request={pendingQuestion}
            variant="tray"
            badgeTone="warning"
            decisionKind="question"
            declineAction="decline-question"
            submitAction="answer-question"
            onAnswer={
              onAnswerQuestion
                ? (requestId, answers) => onAnswerQuestion(requestId, answers, 'answered')
                : undefined
            }
            onDecline={
              onAnswerQuestion
                ? (requestId) => onAnswerQuestion(requestId, {}, 'declined')
                : undefined
            }
          />
        ) : null}

        {/* 2. Human Takeover (`human_takeover` / `AWAITING_HUMAN`) */}
        {awaitingHuman ? (
          <section className="hi0-di-decision-card" data-decision-kind="takeover">
            <div className="hi0-di-decision-card__row">
              <span className="hi0-di-alert__ring" aria-hidden="true">
                <Hand size={14} />
              </span>
              <div className="hi0-di-decision-card__copy">
                <strong className="hi0-di-decision-card__label">
                  {t('desktop.control.awaitingHuman')}
                </strong>
                {takeoverReason ? (
                  <span className="hi0-di-decision-card__sub">{takeoverReason}</span>
                ) : null}
              </div>
              {onHandback ? (
                <button
                  type="button"
                  className="hi0-di-pill-cta hi0-di-pill-cta--handback"
                  data-action="hand-back"
                  onClick={(ev) => {
                    if (!isTrustedPhysicalEvent(ev)) return;
                    onHandback();
                  }}
                >
                  <Hand size={10.5} aria-hidden="true" />
                  <span>{t('drawer.action.handBack')}</span>
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* 2b. Agent Paused (`PAUSED`) */}
        {paused ? (
          <section
            className="hi0-di-decision-card"
            data-decision-kind="paused"
            aria-label={t('drawer.state.paused')}
          >
            <div className="hi0-di-decision-card__row">
              <span className="hi0-di-alert__ring" aria-hidden="true">
                <LockOpen size={14} />
              </span>
              <div className="hi0-di-decision-card__copy">
                <strong className="hi0-di-decision-card__label">
                  {t('drawer.state.pausedBanner')}
                </strong>
              </div>
              {onResumeAgent ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={resumingAgent}
                  data-action="resume-agent"
                  aria-label={t('drawer.action.resume')}
                  onClick={(ev) => void resumeAgentTrusted(ev)}
                >
                  <LockOpen size={12} aria-hidden="true" />
                  <span>{t('drawer.action.resume')}</span>
                </Button>
              ) : null}
            </div>
            {resumeError ? (
              <Alert
                tone="danger"
                title={resumeError}
                onDismiss={() => setResumeError(null)}
              />
            ) : null}
          </section>
        ) : null}

        {/* 3. Blocked Agent Action Request while Human Locked */}
        {blockedNotice ? (
          <section className="hi0-di-decision-card" data-decision-kind="blocked-notice">
            <div className="hi0-di-decision-card__row">
              <span className="hi0-di-alert__ring" aria-hidden="true">
                <Hand size={14} />
              </span>
              <div className="hi0-di-decision-card__copy">
                <strong className="hi0-di-decision-card__label">
                  {t('drawer.requestSummary', {
                    summary: formatActivitySummary(blockedNotice, locale),
                  })}
                </strong>
              </div>
              {onResolveBlockedNotice ? (
                <button
                  type="button"
                  className="hi0-di-alert__cta"
                  data-action={controlLocked ? 'unlock-human' : 'hand-back'}
                  onClick={(ev) => {
                    if (!isTrustedPhysicalEvent(ev)) return;
                    onResolveBlockedNotice();
                  }}
                >
                  {controlLocked ? t('drawer.action.unlock') : t('drawer.action.handBack')}
                </button>
              ) : null}
              {onDismissBlocked ? (
                <button
                  type="button"
                  className="hi0-di-micro-btn"
                  aria-label={t('drawer.action.dismissRequestAria')}
                  onClick={(ev) => {
                    if (!isTrustedPhysicalEvent(ev)) return;
                    onDismissBlocked();
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* 4. Outbound Egress Firewall Domain Quick-Allow */}
        {blockedEgressDomain ? (
          <section className="hi0-di-decision-card" data-decision-kind="egress-domain">
            <div className="hi0-di-decision-card__row">
              <span className="hi0-di-alert__ring" aria-hidden="true">
                <ShieldAlert size={14} />
              </span>
              <div className="hi0-di-decision-card__copy">
                <strong className="hi0-di-decision-card__label">
                  {t('drawer.state.blockedDomain', { domain: blockedEgressDomain })}
                </strong>
              </div>
              {onOpenNetworkSettings ? (
                <button
                  type="button"
                  className="hi0-di-alert__link"
                  data-action="manage-firewall"
                  aria-label={t('drawer.action.manageFirewallAria')}
                  onClick={(ev) => {
                    if (!isTrustedPhysicalEvent(ev)) return;
                    onOpenNetworkSettings();
                  }}
                >
                  {t('drawer.action.manageFirewall')}
                </button>
              ) : null}
              {onAllowDomain ? (
                <button
                  type="button"
                  className="hi0-di-alert__cta"
                  data-action="allow-domain"
                  disabled={allowingDomain}
                  onClick={(ev) => {
                    if (!isTrustedPhysicalEvent(ev)) return;
                    onAllowDomain(blockedEgressDomain);
                  }}
                >
                  {t('drawer.action.allowDomain')}
                </button>
              ) : null}
              {onDismissDomain ? (
                <button
                  type="button"
                  className="hi0-di-micro-btn"
                  aria-label={t('drawer.action.dismissRequestAria')}
                  onClick={(ev) => {
                    if (!isTrustedPhysicalEvent(ev)) return;
                    onDismissDomain(blockedEgressDomain);
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* 5. SHA-256 Argument-Hash Connector Action Approvals */}
        {pendingApprovals.map((item) => {
          const actionTitle = formatConnectorActionTitle(item, locale);
          const connectorLabel = formatConnectorName(item.connector, locale);
          const previewLines = formatApprovalPreviewLines(item, locale);
          const technicalDetails = buildApprovalTechnicalDetails(item, locale);
          const busy = effectiveDecidingApprovalId === item.id;
          const cardError = approvalErrors[item.id];
          return (
            <section
              key={item.id}
              className="hi0-di-decision-card"
              data-decision-kind="connector-approval"
            >
              <div className="hi0-di-decision-card__top">
                <span className="hi0-di-alert__ring" aria-hidden="true">
                  <Wrench size={13} />
                </span>
                <Badge size="sm" tone="warning">
                  {connectorLabel}
                </Badge>
                <strong className="hi0-di-decision-card__tool">{actionTitle}</strong>
              </div>
              {previewLines.length > 0 ? (
                <div className="hi0-di-decision-card__preview-lines">
                  {previewLines.map((line, idx) => (
                    <p key={`${item.id}-line-${idx}`} className="hi0-di-decision-card__preview">
                      {line}
                    </p>
                  ))}
                </div>
              ) : null}
              <TechnicalDetailsDisclosure compact details={technicalDetails} />
              {cardError ? (
                <Alert
                  tone="danger"
                  title={cardError}
                  onDismiss={() =>
                    setApprovalErrors((prev) => {
                      const next = { ...prev };
                      delete next[item.id];
                      return next;
                    })
                  }
                />
              ) : null}
              <div className="hi0-di-decision-card__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  data-action="deny-connector"
                  onClick={(ev) => void decideApprovalTrusted(ev, item.id, 'deny')}
                >
                  <span>{t('security.approval.deny')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  data-action="approve-connector"
                  onClick={(ev) => void decideApprovalTrusted(ev, item.id, 'approve')}
                >
                  <Check size={12} aria-hidden="true" />
                  <span>{t('drawer.needsYou.approve')}</span>
                </Button>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
