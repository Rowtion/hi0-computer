import type { ControlState } from '@hi0/protocol';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Check, Hand, LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { motionTokens, Tooltip } from '../ui';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import type { BuiltinClientId } from '../onboarding/ai-agents';

export interface HandoffBannerProps {
  controlState: ControlState;
  takeoverReason?: string | null;
  externalClient?: { id: BuiltinClientId; name: string } | null;
  externalWaiting?: boolean;
  onResumed: (mode?: 'external_ready' | 'external_resumed') => void;
}

export function HandoffBanner({
  controlState,
  takeoverReason,
  externalClient = null,
  externalWaiting = false,
  onResumed,
}: HandoffBannerProps) {
  const { t } = useI18n();
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reduced = useReducedMotion();

  const visible = controlState === 'AWAITING_HUMAN';
  const wasVisibleRef = useRef(false);
  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      window.hi0Native?.requestAttention?.();
    }
    wasVisibleRef.current = visible;
  }, [visible]);

  const reason = takeoverReason?.trim() || t('security.handoff.defaultReason');

  async function handleResume() {
    if (resuming) return;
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

  const ctaLabel = resuming
    ? t('security.handoff.resuming')
    : !externalWaiting
      ? externalClient
        ? t('security.handoff.doneOpenClient', { name: externalClient.name })
        : t('security.handoff.doneExternal')
      : t('security.handoff.doneResume');

  const orbSpring = { type: 'spring' as const, stiffness: 360, damping: 28, mass: 0.85 };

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

              {error ? (
                <span className="hi0-handoff-bar__error" role="alert">
                  {error}
                </span>
              ) : null}
            </div>
          </div>

          <Tooltip content={ctaLabel} side="bottom">
            <motion.button
              key="hi0-handoff-orb"
              type="button"
              className="hi0-handoff-orb"
              aria-label={ctaLabel}
              disabled={resuming}
              onClick={() => void handleResume()}
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.45, x: -16 }}
              animate={{
                opacity: 1,
                scale: 1,
                x: 0,
                transition: reduced ? { duration: 0.1 } : orbSpring,
              }}
              exit={{
                opacity: 0,
                scale: reduced ? 1 : 0.45,
                x: reduced ? 0 : -16,
                transition: { duration: 0.14, ease: [0.7, 0, 0.84, 0] },
              }}
            >
              {resuming ? (
                <LoaderCircle size={14} className="hi0-spin" aria-hidden="true" />
              ) : (
                <Check size={15} strokeWidth={2.35} aria-hidden="true" />
              )}
            </motion.button>
          </Tooltip>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
