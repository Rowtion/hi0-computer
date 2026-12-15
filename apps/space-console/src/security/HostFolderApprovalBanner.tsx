import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Check, FolderGit2, LoaderCircle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { motionTokens, Tooltip } from '../ui';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import type { BuiltinClientId } from '../onboarding/ai-agents';
import {
  resolveFolderLinkRequest,
  type PendingHostFolderLinkRequest,
} from '../settings/space-types';

export interface HostFolderApprovalBannerProps {
  pending: readonly PendingHostFolderLinkRequest[];
  externalClient?: { id: BuiltinClientId; name: string } | null;
  onResolved: (
    id: string,
    decision: 'allow' | 'deny',
    mode?: 'external_resumed' | 'external_ready',
  ) => void;
}

export function HostFolderApprovalBanner({
  pending,
  externalClient = null,
  onResolved,
}: HostFolderApprovalBannerProps) {
  const { t } = useI18n();
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reduced = useReducedMotion();

  const current = pending[0] ?? null;

  useEffect(() => {
    if (current?.id) {
      window.hi0Native?.requestAttention?.();
    }
  }, [current?.id]);

  async function handleDecision(decision: 'allow' | 'deny') {
    if (!current || resolvingId === current.id) return;
    setResolvingId(current.id);
    setError(null);
    const res = await resolveFolderLinkRequest(current.id, decision);
    setResolvingId(null);
    if (!res.ok) {
      setError(res.error ?? t('security.approval.handleFailed'));
      return;
    }
    if (decision === 'allow' && res.mode === 'external_ready' && externalClient) {
      const isEmbedded = typeof window !== 'undefined' && window.parent && window.parent !== window;
      if (!isEmbedded) {
        void hubFetch(`/api/mcp/clients/${encodeURIComponent(externalClient.id)}/open`, {
          method: 'POST',
        }).catch(() => null);
      }
    }
    onResolved(current.id, decision, res.mode);
  }

  const allowLabel =
    current && resolvingId === current.id
      ? t('security.folderApproval.linking')
      : t('security.folderApproval.allow');
  const denyLabel = t('security.approval.deny');
  const orbSpring = { type: 'spring' as const, stiffness: 360, damping: 28, mass: 0.85 };

  return (
    <AnimatePresence>
      {current ? (
        <motion.div
          key={current.id}
          className="hi0-handoff-cluster arc-ui"
          role="alertdialog"
          aria-modal="false"
          aria-labelledby="hi0-folder-approval-title"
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
            <FolderGit2
              size={14}
              strokeWidth={2.1}
              className="hi0-handoff-bar__icon"
              aria-hidden="true"
            />
            <div className="hi0-handoff-bar__body">
              <span id="hi0-folder-approval-title" className="hi0-handoff-bar__reason">
                {current.client ? `${current.client} · ` : ''}
                {t('security.folderApproval.title', { name: current.name })}
              </span>
              <span
                className="hi0-handoff-bar__target hi0-handoff-bar__target--static"
                title={current.hostPath}
              >
                <span>{current.hostPath}</span>
              </span>
              {pending.length > 1 ? (
                <span className="hi0-handoff-bar__count">1/{pending.length}</span>
              ) : null}
              {error ? (
                <span className="hi0-handoff-bar__error" role="alert">
                  {error}
                </span>
              ) : null}
            </div>
          </div>

          <Tooltip content={denyLabel} side="bottom">
            <motion.button
              key="hi0-folder-deny-orb"
              type="button"
              className="hi0-handoff-orb hi0-handoff-orb--secondary"
              aria-label={denyLabel}
              disabled={resolvingId === current.id}
              onClick={() => void handleDecision('deny')}
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.45, x: -12 }}
              animate={{
                opacity: 1,
                scale: 1,
                x: 0,
                transition: reduced ? { duration: 0.1 } : orbSpring,
              }}
              exit={{
                opacity: 0,
                scale: reduced ? 1 : 0.45,
                x: reduced ? 0 : -12,
                transition: { duration: 0.14, ease: [0.7, 0, 0.84, 0] },
              }}
            >
              <X size={14} strokeWidth={2.3} aria-hidden="true" />
            </motion.button>
          </Tooltip>

          <Tooltip content={allowLabel} side="bottom">
            <motion.button
              key="hi0-folder-allow-orb"
              type="button"
              className="hi0-handoff-orb"
              aria-label={allowLabel}
              disabled={resolvingId === current.id}
              onClick={() => void handleDecision('allow')}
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
              {resolvingId === current.id ? (
                <LoaderCircle size={14} className="hi0-spin" aria-hidden="true" />
              ) : (
                <Check size={15} strokeWidth={2.4} aria-hidden="true" />
              )}
            </motion.button>
          </Tooltip>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
