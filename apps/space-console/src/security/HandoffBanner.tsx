import type { ControlState } from '@hi0/protocol';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Check, Clock, Hand, LoaderCircle, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { motionTokens } from '../ui';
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
  deadlineAt?: number | null;
  onResumed: (mode?: 'external_ready' | 'external_resumed') => void;
  onCancelled?: () => void;
}

export function HandoffBanner({
  controlState,
  takeoverReason,
  externalClient = null,
  externalWaiting = false,
  deadlineAt = null,
  onResumed,
  onCancelled,
}: HandoffBannerProps) {
  const { t } = useI18n();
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: deadlineAt is an intentional trigger dependency to reset the countdown timer when deadline changes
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

  const remainingSec = hasActiveDeadline
    ? Math.max(0, Math.ceil((deadlineAt - nowMs) / 1000))
    : null;
  const isExpired =
    (remainingSec !== null && remainingSec <= 0) ||
    (!hasActiveDeadline && hadDeadline && !externalWaiting);
  const isWarning = remainingSec !== null && remainingSec > 0 && remainingSec <= WARN_THRESHOLD_SEC;
  const showTimer = hasActiveDeadline || isExpired;
  const countdownText = remainingSec !== null ? formatCountdown(remainingSec) : '0:00';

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
        setError(data.error ?? t('security.handoff.resumeFailed'));
        return;
      }
      const isEmbedded = typeof window !== 'undefined' && window.parent && window.parent !== window;
      if (isEmbedded) {
        try {
          window.parent.postMessage(
            { type: 'hi0:handoff-resumed', mode: data.mode ?? 'external_ready' },
            '*',
          );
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
      setError(t('security.approval.serviceUnavailable'));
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
        setError(data.error ?? t('security.handoff.cancelFailed'));
        return;
      }
      onCancelled?.();
    } catch {
      setError(t('security.approval.serviceUnavailable'));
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
  const actionSpring = { type: 'spring' as const, stiffness: 360, damping: 28, mass: 0.85 };

  return (
    <AnimatePresence>
      {visible ? (
        <motion.div
          key="hi0-handoff-cluster"
          className="hi0-handoff-cluster arc-ui"
          role="status"
          aria-live="polite"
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
          <div className="hi0-handoff-bar">
            <Hand
              size={14}
              strokeWidth={2.1}
              className="hi0-handoff-bar__icon"
              aria-hidden="true"
            />

            <div className="hi0-handoff-bar__body">
              <span className="hi0-handoff-bar__reason" title={reason}>
                {reason}
              </span>

              {showTimer ? (
                <span
                  className={`hi0-handoff-bar__timer${
                    isExpired
                      ? ' hi0-handoff-bar__timer--expired'
                      : isWarning
                        ? ' hi0-handoff-bar__timer--warn'
                        : ''
                  }`}
                  aria-label={
                    isExpired
                      ? t('security.handoff.waitExpired')
                      : t('security.handoff.timerAria', { time: countdownText })
                  }
                >
                  <Clock size={11.5} strokeWidth={2.2} aria-hidden="true" />
                  <span>{isExpired ? t('security.handoff.waitExpired') : countdownText}</span>
                </span>
              ) : null}

              {error ? (
                <span className="hi0-handoff-bar__error" role="alert">
                  {error}
                </span>
              ) : null}
            </div>
          </div>

          <div className="hi0-handoff-actions">
            <motion.button
              key="hi0-handoff-cancel"
              type="button"
              className="hi0-handoff-action hi0-handoff-action--secondary"
              disabled={busy}
              onClick={() => void handleCancel()}
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.88, x: -10 }}
              animate={{
                opacity: 1,
                scale: 1,
                x: 0,
                transition: reduced ? { duration: 0.1 } : actionSpring,
              }}
              exit={{
                opacity: 0,
                scale: reduced ? 1 : 0.88,
                x: reduced ? 0 : -10,
                transition: { duration: 0.14, ease: [0.7, 0, 0.84, 0] },
              }}
            >
              {cancelling ? (
                <LoaderCircle size={13.5} className="hi0-spin" aria-hidden="true" />
              ) : (
                <X size={13.5} strokeWidth={2.25} aria-hidden="true" />
              )}
              <span>{cancelLabel}</span>
            </motion.button>

            <motion.button
              key="hi0-handoff-done"
              type="button"
              className="hi0-handoff-action hi0-handoff-action--primary"
              disabled={busy}
              onClick={() => void handleResume()}
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.88, x: -14 }}
              animate={{
                opacity: 1,
                scale: 1,
                x: 0,
                transition: reduced ? { duration: 0.1 } : actionSpring,
              }}
              exit={{
                opacity: 0,
                scale: reduced ? 1 : 0.88,
                x: reduced ? 0 : -14,
                transition: { duration: 0.14, ease: [0.7, 0, 0.84, 0] },
              }}
            >
              {resuming ? (
                <LoaderCircle size={13.5} className="hi0-spin" aria-hidden="true" />
              ) : (
                <Check size={14} strokeWidth={2.35} aria-hidden="true" />
              )}
              <span>{ctaLabel}</span>
            </motion.button>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
