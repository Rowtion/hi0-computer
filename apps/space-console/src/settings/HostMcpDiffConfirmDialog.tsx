import { useCallback, useState } from 'react';
import { useI18n } from '../i18n';
import { formatUserError } from '../lib/error-format';
import { hubMutate } from '../lib/hub-mutation';
import {
  BUILTIN_AGENT_META,
  isBuiltinClientConfigured,
  type HostMcpClientStatus,
} from '../onboarding/ai-agents';
import { applyMcpClientsPayload, refreshMcpClients, type McpOsUser } from '../stores/mcp-clients-store';
import { Button, Dialog, DialogContent } from '../ui';

interface HostMcpDiffFilePreview {
  path: string;
  existed: boolean;
  changed: boolean;
  unifiedDiff: string;
}

interface HostMcpDiffPreviewPayload {
  clientId: string;
  operation: 'install' | 'uninstall';
  primaryConfigPath: string;
  hasChanges: boolean;
  diffHash: string;
  files: HostMcpDiffFilePreview[];
}

interface HostMcpInstallResultPayload {
  ok?: boolean;
  clients?: HostMcpClientStatus[];
  users?: McpOsUser[];
}

/** Fetch a read-only unified diff preview for a host MCP config write (0 disk writes). */
async function fetchHostMcpInstallPreview(clientId: string, fallbackError?: string) {
  return hubMutate<{ ok?: boolean; preview?: HostMcpDiffPreviewPayload }>(
    `/api/mcp/clients/${encodeURIComponent(clientId)}/install`,
    {
      method: 'POST',
      json: { previewOnly: true },
      fallbackError,
      validate: (d) =>
        Boolean(
          d && typeof d === 'object' && (d as { ok?: unknown }).ok && (d as { preview?: unknown }).preview,
        ),
    },
  );
}

/** Execute a host MCP config install ONLY with explicit human confirmation and approved diff hash. */
async function confirmHostMcpInstall(
  clientId: string,
  approvedDiffHash: string,
  fallbackError?: string,
) {
  return hubMutate<HostMcpInstallResultPayload>(
    `/api/mcp/clients/${encodeURIComponent(clientId)}/install`,
    {
      method: 'POST',
      json: { confirmWrite: true, approvedDiffHash },
      fallbackError,
      validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
    },
  );
}

export function useHostMcpClientToggle(deps: {
  announce: (msg: string, opts?: { politeness?: 'polite' | 'assertive' }) => void;
  setFeedback: (next: { clientId: string; tone: 'ok' | 'error'; text: string } | null) => void;
  onChanged?: () => void;
}) {
  const { announce, setFeedback, onChanged } = deps;
  const { t, locale } = useI18n();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDiff, setPendingDiff] = useState<{
    client: HostMcpClientStatus;
    preview: HostMcpDiffPreviewPayload;
  } | null>(null);

  const finishMutation = useCallback(
    (client: HostMcpClientStatus, shouldInstall: boolean, data: HostMcpInstallResultPayload) => {
      if (Array.isArray(data.clients) || Array.isArray(data.users)) {
        applyMcpClientsPayload({
          ...(Array.isArray(data.clients) ? { clients: data.clients } : {}),
          ...(Array.isArray(data.users) ? { users: data.users } : {}),
        });
      } else {
        void refreshMcpClients();
      }
      if (shouldInstall) {
        const meta = BUILTIN_AGENT_META[client.id];
        const nextStep = meta
          ? `${t(meta.openTipKey, { name: meta.name })} · ${t(meta.connectHintKey, { name: meta.name })}`
          : t('settings.mcp.status.awaitingHandshake');
        setFeedback({ clientId: client.id, tone: 'ok', text: nextStep });
        announce(nextStep, { politeness: 'polite' });
      }
      onChanged?.();
    },
    [announce, onChanged, setFeedback, t],
  );

  const handleConfirmDiffWrite = useCallback(async () => {
    if (!pendingDiff || busyId) return;
    const { client, preview } = pendingDiff;
    setBusyId(client.id);
    setFeedback(null);
    try {
      const fallback = t('settings.mcp.connectError');
      const result = await confirmHostMcpInstall(client.id, preview.diffHash, fallback);
      if (!result.ok) {
        const formatted = formatUserError(result.error, { fallbackMessage: fallback, locale });
        setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
        announce(formatted.summary, { politeness: 'assertive' });
        return;
      }
      setPendingDiff(null);
      finishMutation(client, true, result.data);
    } finally {
      setBusyId(null);
    }
  }, [announce, busyId, finishMutation, locale, pendingDiff, setFeedback, t]);

  const handleToggleClient = useCallback(
    async (client: HostMcpClientStatus) => {
      if (busyId) return;
      const shouldInstall = !isBuiltinClientConfigured(client) || Boolean(client.needsUpgrade);
      setBusyId(client.id);
      setFeedback(null);
      try {
        const fallback = shouldInstall ? t('settings.mcp.connectError') : t('settings.mcp.disconnectError');
        if (shouldInstall) {
          const previewRes = await fetchHostMcpInstallPreview(client.id, fallback);
          if (!previewRes.ok || !previewRes.data.preview) {
            const formatted = formatUserError(previewRes.ok ? null : previewRes.error, { fallbackMessage: fallback, locale });
            setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
            announce(formatted.summary, { politeness: 'assertive' });
            return;
          }
          if (previewRes.data.preview.hasChanges) {
            setPendingDiff({ client, preview: previewRes.data.preview });
            return;
          }
          const result = await confirmHostMcpInstall(client.id, previewRes.data.preview.diffHash, fallback);
          if (!result.ok) {
            const formatted = formatUserError(result.error, { fallbackMessage: fallback, locale });
            setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
            announce(formatted.summary, { politeness: 'assertive' });
            return;
          }
          finishMutation(client, true, result.data);
          return;
        }
        const result = await hubMutate<HostMcpInstallResultPayload>(
          `/api/mcp/clients/${encodeURIComponent(client.id)}`,
          { method: 'DELETE', fallbackError: fallback, validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok) },
        );
        if (!result.ok) {
          const formatted = formatUserError(result.error, { fallbackMessage: fallback, locale });
          setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
          announce(formatted.summary, { politeness: 'assertive' });
          return;
        }
        finishMutation(client, false, result.data);
      } finally {
        setBusyId(null);
      }
    },
    [announce, busyId, finishMutation, locale, setFeedback, t],
  );

  return { busyId, pendingDiff, setPendingDiff, handleToggleClient, handleConfirmDiffWrite };
}

interface HostMcpDiffConfirmModalProps {
  clientName: string;
  preview: HostMcpDiffPreviewPayload;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Compact diff-confirmation dialog shown before mutating host AI client config files. */
export function HostMcpDiffConfirmDialog({
  clientName,
  preview,
  busy,
  onCancel,
  onConfirm,
}: HostMcpDiffConfirmModalProps) {
  const { t } = useI18n();
  const changedFiles = preview.files.filter((f) => f.changed);
  const displayFiles = changedFiles.length > 0 ? changedFiles : preview.files;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onCancel(); }}>
      <DialogContent
        title={t('settings.mcp.diffConfirmTitle', { name: clientName })}
        closeLabel={t('common.cancel')}
        className="hi0-mcp-diff-dialog"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--hi0-text-secondary)' }}>
            {t('settings.mcp.diffConfirmDesc')}
          </div>
          <div style={{ overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '46vh' }}>
            {displayFiles.map((file) => (
              <div key={file.path} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <code style={{ fontSize: 11, color: 'var(--hi0-text-secondary)' }}>{file.path}</code>
                <pre
                  style={{
                    margin: 0,
                    padding: 10,
                    borderRadius: 10,
                    fontSize: 11,
                    lineHeight: 1.45,
                    overflowX: 'auto',
                    background: 'var(--hi0-surface-subtle)',
                    border: '1px solid var(--hi0-border-subtle)',
                  }}
                >
                  {file.unifiedDiff || t('settings.mcp.diffConfirmNoChanges')}
                </pre>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              disabled={busy}
              data-testid="host-mcp-diff-confirm-btn"
              onClick={onConfirm}
            >
              {t('settings.mcp.diffConfirmAction')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
