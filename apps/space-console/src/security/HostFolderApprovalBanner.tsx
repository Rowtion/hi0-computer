import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { Check, FolderGit2, LoaderCircle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, motionTokens, useLiveAnnouncer } from '../ui';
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
  externalWaiting?: boolean;
  onResolved: (
    id: string,
    decision: 'allow' | 'deny',
    mode?: 'external_resumed' | 'external_ready',
  ) => void;
}

export function HostFolderApprovalBanner({
  pending,
  externalClient = null,
  externalWaiting = false,
  onResolved,
}: HostFolderApprovalBannerProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reduced = useReducedMotion();

  const current = pending[0] ?? null;

  useEffect(() => {
    if (current?.id) {
      window.hi0Native?.requestAttention?.();
      const titleText = `${current.client ? `${current.client} · ` : ''}${t('security.folderApproval.title', { name: current.name })}`;
      const queueText = pending.length > 1 ? ` (1/${pending.length})` : '';
      announce(`${titleText} — ${current.hostPath}${queueText}`, {
        politeness: 'assertive',
        dedupeKey: `folder-approval:${current.id}`,
      });
    }
  }, [announce, current?.id, current?.client, current?.name, current?.hostPath, pending.length, t]);

  useEffect(() => {
    if (error) {
      announce(error, { politeness: 'assertive' });
    }
  }, [announce, error]);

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

  const isResolving = Boolean(current && resolvingId === current.id);
  const allowLabel = isResolving
    ? t('security.folderApproval.linking')
    : !externalWaiting && externalClient
      ? t('security.folderApproval.allowOpenClient', { name: externalClient.name })
      : t('security.folderApproval.allow');
  const denyLabel = t('security.approval.deny');

  return (
    <AnimatePresence>
      {current ? (
        <m.div
          key={current.id}
          className="hi0-handoff-cluster arc-ui"
          role="alertdialog"
          aria-modal="false"
          aria-labelledby="hi0-folder-approval-title"
          aria-describedby={
            pending.length > 1
              ? 'hi0-folder-approval-path hi0-folder-approval-count'
              : 'hi0-folder-approval-path'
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
          <div className="hi0-handoff-bar">
            <div className="hi0-handoff-bar__content">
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
                  id="hi0-folder-approval-path"
                  className="hi0-handoff-bar__target hi0-handoff-bar__target--static"
                  title={current.hostPath}
                >
                  <span>{current.hostPath}</span>
                </span>
                {pending.length > 1 ? (
                  <span id="hi0-folder-approval-count" className="hi0-handoff-bar__count">
                    1/{pending.length}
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
                className="hi0-handoff-pill hi0-handoff-pill--secondary"
                data-action="deny-folder"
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
                className="hi0-handoff-pill hi0-handoff-pill--primary"
                data-action="allow-folder"
                aria-label={allowLabel}
                disabled={isResolving}
                onClick={() => void handleDecision('allow')}
              >
                {isResolving ? (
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
