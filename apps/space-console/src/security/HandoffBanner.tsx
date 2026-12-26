import type { ControlState } from '@hi0/protocol';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { Check, Clock, Hand, LoaderCircle, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, motionTokens, useLiveAnnouncer, useMilestoneAnnouncer, VisuallyHidden } from '../ui';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import type { BuiltinClientId } from '../onboarding/ai-agents';

const WARN_THRESHOLD_SEC = 30;

function formatCountdown(remainingSec: number): string {
  const clamped = Math.max(0, remainingSec);
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export interface HandoffBannerProps {
  controlState: ControlState;
  takeoverReason?: string | null;
  externalClient?: { id: BuiltinClientId; name: string } | null;
  externalWaiting?: boolean;
  clearsClipboard?: boolean;
  deadlineAt?: number | null;
  onResumed: (mode?: 'external_ready' | 'external_resumed') => void;
  onCancelled?: () => void;
}

export function HandoffBanner({
  controlState,
  takeoverReason,
  externalClient = null,
  externalWaiting = false,
  clearsClipboard = true,
  deadlineAt = null,
  onResumed,
  onCancelled,
}: HandoffBannerProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();
  const milestones = useMilestoneAnnouncer();
  const [resuming, setResuming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [hadDeadline, setHadDeadline] = useState(false);
  const reduced = useReducedMotion();

  const visible = controlState === 'AWAITING_HUMAN';
  const hasActiveDeadline = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt);
  const busy = resuming || cancelling;

  const wasVisibleRef = useRef(false);
  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      window.hi0Native?.requestAttention?.();
    }
    if (!visible) {
      setHadDeadline(false);
      setError(null);
    }
    wasVisibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    if (hasActiveDeadline) {
      setHadDeadline(true);
      setNowMs(Date.now());
      const timer = window.setInterval(() => {
        setNowMs(Date.now());
      }, 1000);
      return () => {
        window.clearInterval(timer);
      };
    }
    return undefined;
  }, [visible, hasActiveDeadline, deadlineAt]);

  const reason = takeoverReason?.trim() || t('security.handoff.defaultReason');

  const remainingSec = hasActiveDeadline ? Math.max(0, Math.ceil((deadlineAt - nowMs) / 1000)) : null;
  const isExpired =
    (remainingSec !== null && remainingSec <= 0) ||
    (!hasActiveDeadline && hadDeadline && !externalWaiting);
  const isWarning = remainingSec !== null && remainingSec > 0 && remainingSec <= WARN_THRESHOLD_SEC;
  const showTimer = hasActiveDeadline || isExpired;
  const countdownText = remainingSec !== null ? formatCountdown(remainingSec) : '0:00';

  const handoffPhaseStartedRef = useRef(false);
  useEffect(() => {
    if (!visible) {
      handoffPhaseStartedRef.current = false;
      milestones.reset();
      return;
    }
    const alreadyStarted = handoffPhaseStartedRef.current;
    handoffPhaseStartedRef.current = true;
    if (isExpired) {
      const expiredText = t('security.handoff.waitExpired');
      milestones.announceTransition(
        'expired',
        alreadyStarted ? expiredText : `${reason}. ${expiredText}`,
        { group: 'handoff-phase', politeness: 'polite', dedupeKey: 'handoff:expired' },
      );
      return;
    }
    if (isWarning) {
      const warnText = t('security.handoff.timerAria', { time: countdownText });
      milestones.announceTransition(
        'warning',
        alreadyStarted ? warnText : `${reason}. ${warnText}`,
        { group: 'handoff-phase', politeness: 'polite', dedupeKey: 'handoff:warning' },
      );
      return;
    }
    milestones.announceTransition('started', reason, {
      group: 'handoff-phase',
      politeness: 'polite',
      dedupeKey: 'handoff:start',
    });
  }, [countdownText, isExpired, isWarning, milestones, reason, t, visible]);

  async function handleResume() {
    if (busy) return;
    setResuming(true);
    setError(null);
    try {
      const res = await hubFetch('/api/agent/handoff/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'external_ready' }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        mode?: 'external_ready' | 'external_resumed';
        error?: string;
      };
      if (!res.ok || !data.ok) {
        const errMsg = data.error ?? t('security.handoff.resumeFailed');
        setError(errMsg);
        announce(errMsg, { politeness: 'assertive', dedupeKey: 'handoff:error' });
        return;
      }
      const isEmbedded = typeof window !== 'undefined' && window.parent && window.parent !== window;
      if (isEmbedded) {
        try {
          window.parent.postMessage({ type: 'hi0:handoff-resumed', mode: data.mode ?? 'external_ready' }, '*');
        } catch {
          // Ignore cross-origin postMessage restrictions
        }
      } else if (data.mode === 'external_ready' && externalClient) {
        void hubFetch(`/api/mcp/clients/${encodeURIComponent(externalClient.id)}/open`, {
          method: 'POST',
        }).catch(() => null);
      }
      onResumed(data.mode);
    } catch {
      const errMsg = t('security.approval.serviceUnavailable');
      setError(errMsg);
      announce(errMsg, { politeness: 'assertive', dedupeKey: 'handoff:error' });
    } finally {
      setResuming(false);
    }
  }

  async function handleCancel() {
    if (busy) return;
    setCancelling(true);
    setError(null);
    try {
      const res = await hubFetch('/api/agent/handoff/cancel', {
        method: 'POST',
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        const errMsg = data.error ?? t('security.handoff.cancelFailed');
        setError(errMsg);
        announce(errMsg, { politeness: 'assertive', dedupeKey: 'handoff:error' });
        return;
      }
      onCancelled?.();
    } catch {
      const errMsg = t('security.approval.serviceUnavailable');
      setError(errMsg);
      announce(errMsg, { politeness: 'assertive', dedupeKey: 'handoff:error' });
    } finally {
      setCancelling(false);
    }
  }

  const ctaLabel = resuming
    ? t('security.handoff.resuming')
    : !externalWaiting
      ? externalClient
        ? t('security.handoff.doneOpenClient', { name: externalClient.name })
        : t('security.handoff.doneExternal')
      : t('security.handoff.doneResume');

  const cancelLabel = cancelling ? t('security.handoff.cancelling') : t('security.handoff.cancel');
  return (
    <AnimatePresence>
      {visible ? (
        <m.div
          key="hi0-handoff-cluster"
          className="hi0-handoff-cluster arc-ui"
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: -12, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={
            reduced
              ? { opacity: 0 }
              : { opacity: 0, y: -8, scale: 0.97, transition: { duration: motionTokens.duration.fast } }
          }
          transition={
            reduced
              ? { duration: motionTokens.duration.instant }
              : { default: motionTokens.spring.snappy, opacity: { duration: motionTokens.duration.fast } }
          }
        >
          <div className="hi0-handoff-bar">
            <div className="hi0-handoff-bar__content">
              <Hand size={14} strokeWidth={2.1} className="hi0-handoff-bar__icon" aria-hidden="true" />

              <div className="hi0-handoff-bar__body">
                <span className="hi0-handoff-bar__reason" title={reason}>
                  {reason}
                </span>

                {showTimer ? (
                  <time
                    className={`hi0-handoff-bar__timer${
                      isExpired
                        ? ' hi0-handoff-bar__timer--expired'
                        : isWarning
                          ? ' hi0-handoff-bar__timer--warn'
                          : ''
                    }`}
                    dateTime={remainingSec !== null && !isExpired ? `PT${remainingSec}S` : undefined}
                  >
                    <Clock size={11.5} strokeWidth={2.2} aria-hidden="true" />
                    {isExpired ? (
                      <span>{t('security.handoff.waitExpired')}</span>
                    ) : (
                      <>
                        <VisuallyHidden>
                          {t('security.handoff.timerAria', { time: countdownText })}
                        </VisuallyHidden>
                        <span aria-hidden="true">{countdownText}</span>
                      </>
                    )}
                  </time>
                ) : null}

                {clearsClipboard ? (
                  <span className="hi0-handoff-bar__note">
                    {t('security.handoff.clearsClipboard')}
                  </span>
                ) : null}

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
                className="hi0-handoff-pill hi0-handoff-pill--secondary hi0-handoff-action--secondary"
                data-action="cancel-handoff"
                aria-label={cancelLabel}
                disabled={busy}
                onClick={() => void handleCancel()}
              >
                {cancelling ? (
                  <LoaderCircle size={13} className="hi0-spin" aria-hidden="true" />
                ) : (
                  <X size={13} strokeWidth={2.3} aria-hidden="true" />
                )}
                <span>{cancelLabel}</span>
              </Button>

              <Button
                variant="ghost"
                size="sm"
                className="hi0-handoff-pill hi0-handoff-pill--primary hi0-handoff-action--primary"
                data-action="hand-back"
                aria-label={ctaLabel}
                disabled={busy}
                onClick={() => void handleResume()}
              >
                {resuming ? (
                  <LoaderCircle size={13} className="hi0-spin" aria-hidden="true" />
                ) : (
                  <Check size={13.5} strokeWidth={2.5} aria-hidden="true" />
                )}
                <span>{ctaLabel}</span>
              </Button>
            </div>
          </div>
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}
