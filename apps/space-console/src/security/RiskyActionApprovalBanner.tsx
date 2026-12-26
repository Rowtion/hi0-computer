import type { PendingRiskyActionRequest, RiskyActionDecision } from '@hi0/protocol';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { Check, LoaderCircle, Pause, ShieldAlert, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, motionTokens, useLiveAnnouncer } from '../ui';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';

export interface RiskyActionApprovalBannerProps {
  pending: readonly PendingRiskyActionRequest[];
  onResolved: (id: string, decision: RiskyActionDecision) => void;
}

async function submitRiskyActionDecision(
  id: string,
  decision: RiskyActionDecision,
  fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await hubFetch(
      `/api/managed/risky-actions/${encodeURIComponent(id)}/decision`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      },
      fetchImpl,
    );
    const data = (await res.json().catch(() => ({ ok: false }))) as {
      ok?: boolean;
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      return { ok: false, error: data.error };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function RiskyActionApprovalBanner({
  pending,
  onResolved,
}: RiskyActionApprovalBannerProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [resolving, setResolving] = useState<{
    id: string;
    decision: RiskyActionDecision;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reduced = useReducedMotion();

  const current = pending[0] ?? null;
  const displayTarget = current ? (current.command ?? current.path ?? current.target) : '';
  const cwdSuffix =
    current?.cwd && current.cwd !== '/workspace' ? ` (${current.cwd})` : '';
  const reasonText = current ? `${current.reason}${cwdSuffix}` : '';

  useEffect(() => {
    if (current?.id) {
      window.hi0Native?.requestAttention?.();
      const titleText = `${current.client || t('security.riskyAction.defaultClient')} · ${current.label}`;
      const queueText = pending.length > 1 ? ` (1/${pending.length})` : '';
      announce(`${titleText} — ${displayTarget} — ${reasonText}${queueText}`, {
        politeness: 'assertive',
        dedupeKey: `risky-action:${current.id}`,
      });
    }
  }, [
    announce,
    current?.id,
    current?.client,
    current?.label,
    displayTarget,
    reasonText,
    pending.length,
    t,
  ]);

  useEffect(() => {
    if (error) {
      announce(error, { politeness: 'assertive' });
    }
  }, [announce, error]);

  async function handleDecision(decision: RiskyActionDecision) {
    if (!current || resolving?.id === current.id) return;
    setResolving({ id: current.id, decision });
    setError(null);
    const res = await submitRiskyActionDecision(current.id, decision);
    setResolving(null);
    if (!res.ok) {
      setError(res.error ?? t('security.approval.handleFailed'));
      return;
    }
    onResolved(current.id, decision);
  }

  const isResolving = Boolean(current && resolving?.id === current.id);
  const denyLabel = t('security.approval.deny');
  const pauseLabel = t('security.riskyAction.pauseAgent');
  const allowLabel =
    isResolving && resolving?.decision === 'allow_once'
      ? t('security.riskyAction.allowing')
      : t('security.riskyAction.allowOnce');

  return (
    <AnimatePresence>
      {current ? (
        <m.div
          key={current.id}
          className="hi0-handoff-cluster arc-ui"
          role="alertdialog"
          aria-modal="false"
          aria-labelledby="hi0-risky-approval-title"
          aria-describedby={
            pending.length > 1
              ? 'hi0-risky-approval-target hi0-risky-approval-reason hi0-risky-approval-count'
              : 'hi0-risky-approval-target hi0-risky-approval-reason'
          }
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: -12, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={
            reduced
              ? { opacity: 0 }
              : {
                  opacity: 0,
                  y: -8,
                  scale: 0.97,
                  transition: { duration: motionTokens.duration.fast },
                }
          }
          transition={
            reduced
              ? { duration: motionTokens.duration.instant }
              : {
                  default: motionTokens.spring.snappy,
                  opacity: { duration: motionTokens.duration.fast },
                }
          }
        >
          <div className="hi0-handoff-bar hi0-handoff-bar--risky">
            <div className="hi0-handoff-bar__content">
              <ShieldAlert
                size={15}
                strokeWidth={2.1}
                className="hi0-handoff-bar__icon"
                aria-hidden="true"
              />
              <div className="hi0-handoff-bar__body hi0-handoff-bar__body--stacked">
                <div className="hi0-handoff-bar__headline">
                  <span id="hi0-risky-approval-title" className="hi0-handoff-bar__reason">
                    {current.client || t('security.riskyAction.defaultClient')} · {current.label}
                  </span>
                  <code
                    id="hi0-risky-approval-target"
                    className="hi0-handoff-bar__target hi0-handoff-bar__target--static hi0-handoff-bar__code"
                    title={displayTarget}
                  >
                    <span>{displayTarget}</span>
                  </code>
                  {pending.length > 1 ? (
                    <span id="hi0-risky-approval-count" className="hi0-handoff-bar__count">
                      1/{pending.length}
                    </span>
                  ) : null}
                </div>
                <span id="hi0-risky-approval-reason" className="hi0-handoff-bar__sub">
                  {reasonText}
                </span>
                {error ? (
                  <span className="hi0-handoff-bar__error">
                    {error}
                  </span>
                ) : null}
              </div>
            </div>

            <div className="hi0-handoff-bar__actions">
              <Button
                variant="ghost"
                size="sm"
                className="hi0-handoff-pill hi0-handoff-pill--secondary"
                data-action="deny-risky-action"
                aria-label={denyLabel}
                disabled={isResolving}
                onClick={() => void handleDecision('deny')}
              >
                <X size={13} strokeWidth={2.3} aria-hidden="true" />
                <span>{denyLabel}</span>
              </Button>

              <Button
                variant="ghost"
                size="sm"
                className="hi0-handoff-pill hi0-handoff-pill--secondary"
                data-action="pause-risky-action"
                aria-label={pauseLabel}
                disabled={isResolving}
                onClick={() => void handleDecision('pause_agent')}
              >
                <Pause size={12.5} strokeWidth={2.2} aria-hidden="true" />
                <span>{pauseLabel}</span>
              </Button>

              <Button
                variant="ghost"
                size="sm"
                className="hi0-handoff-pill hi0-handoff-pill--primary"
                data-action="allow-risky-action"
                aria-label={allowLabel}
                disabled={isResolving}
                onClick={() => void handleDecision('allow_once')}
              >
                {isResolving && resolving?.decision === 'allow_once' ? (
                  <LoaderCircle size={13} className="hi0-spin" aria-hidden="true" />
                ) : (
                  <Check size={13.5} strokeWidth={2.5} aria-hidden="true" />
                )}
                <span>{allowLabel}</span>
              </Button>
            </div>
          </div>
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}
