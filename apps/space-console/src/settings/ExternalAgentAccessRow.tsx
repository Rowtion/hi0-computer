import { Check, Copy, Terminal } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { useMcpClientsLease } from '../stores/mcp-clients-store';
import { Badge, Button, Switch } from '../ui';

export interface ExternalAgentAccessRowProps {
  active: boolean;
  onChanged?: () => void;
}

interface ExternalAgentAccessResponse {
  ok?: boolean;
  enabled?: boolean;
  endpoint?: string;
  error?: string;
}

const DEFAULT_LOCAL_MCP_ENDPOINT = 'http://127.0.0.1:1108/mcp';

export function ExternalAgentAccessRow({
  active,
  onChanged,
}: ExternalAgentAccessRowProps) {
  const { t, locale } = useI18n();
  const [enabled, setEnabled] = useState(true);
  const [endpoint, setEndpoint] = useState(DEFAULT_LOCAL_MCP_ENDPOINT);
  const [saving, setSaving] = useState(false);
  const { copied, copy } = useCopyFeedback(1600);
  const [error, setError] = useState<FormattedUserError | null>(null);
  const mcpStore = useMcpClientsLease(active && enabled);
  const statusTone =
    mcpStore.connectedCount > 0
      ? 'success'
      : mcpStore.awaitingHandshakeCount > 0
        ? 'warning'
        : 'neutral';
  const statusLabel =
    mcpStore.connectedCount > 0
      ? t('settings.mcp.status.connected')
      : mcpStore.awaitingHandshakeCount > 0
        ? t('settings.mcp.status.awaitingHandshake')
        : t('settings.mcp.status.notConnected');

  const loadStatus = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/external-agent-access');
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as ExternalAgentAccessResponse | null;
      if (!data || !data.ok) return;
      if (typeof data.enabled === 'boolean') {
        setEnabled(data.enabled);
      }
      if (typeof data.endpoint === 'string' && data.endpoint.trim()) {
        setEndpoint(data.endpoint.trim());
      }
    } catch {
      // Keep default optimistic state when offline or during transient reload
    }
  }, []);

  useEffect(() => {
    if (!active) {
      setError(null);
      return;
    }
    void loadStatus();
  }, [active, loadStatus]);

  const handleToggle = async (next: boolean) => {
    if (saving) return;
    const prev = enabled;
    setEnabled(next);
    setSaving(true);
    setError(null);
    try {
      const res = await hubFetch('/api/system/external-agent-access', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      const data = (await res.json().catch(() => null)) as ExternalAgentAccessResponse | null;
      if (!res.ok || !data?.ok) {
        setEnabled(prev);
        setError(
          formatUserError(data?.error || `HTTP ${res.status}`, {
            fallbackMessage: t('settings.externalAgent.toggleError'),
            locale,
            context: 'connection',
          }),
        );
        return;
      }
      if (typeof data.enabled === 'boolean') {
        setEnabled(data.enabled);
      }
      if (typeof data.endpoint === 'string' && data.endpoint.trim()) {
        setEndpoint(data.endpoint.trim());
      }
      onChanged?.();
    } catch (err) {
      setEnabled(prev);
      setError(
        formatUserError(err, {
          fallbackMessage: t('settings.externalAgent.toggleError'),
          locale,
          context: 'connection',
        }),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleCopyEndpoint = () => {
    void copy(endpoint);
  };

  return (
    <div
      className="hi0-macset__row"
      data-setting="external-agent-access"
      data-enabled={enabled}
    >
      <div className="hi0-macset__row-left">
        <span className="hi0-macset__row-icon" aria-hidden="true">
          <Terminal size={17} strokeWidth={1.9} />
        </span>
        <div className="hi0-macset__row-text">
          <span className="hi0-macset__row-title">{t('settings.externalAgent.title')}</span>
          <span className="hi0-macset__row-sub">{t('settings.externalAgent.desc')}</span>
          {error ? (
            <div className="hi0-macset__row-error" role="alert">
              <span>{error.message}</span>
              <TechnicalDetailsDisclosure compact details={error.technicalDetail} />
            </div>
          ) : null}
        </div>
      </div>
      <div className="hi0-macset__row-right hi0-macset__row-right--tight">
        {enabled && mcpStore.loaded ? (
          <Badge size="sm" tone={statusTone} data-mcp-status={statusTone}>
            {statusLabel}
          </Badge>
        ) : null}
        {enabled ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            className="hi0-macset__icon-act"
            data-action="copy-mcp-endpoint"
            data-copied={copied || undefined}
            aria-label={
              copied
                ? t('settings.externalAgent.copiedEndpointAria')
                : t('settings.externalAgent.copyEndpointAria', { endpoint })
            }
            title={
              copied
                ? t('common.copied')
                : t('settings.externalAgent.copyEndpointTitle', { endpoint })
            }
            onClick={handleCopyEndpoint}
          >
            {copied ? (
              <Check size={14} strokeWidth={2.2} aria-hidden="true" />
            ) : (
              <Copy size={13.5} strokeWidth={1.8} aria-hidden="true" />
            )}
          </Button>
        ) : null}
        <Switch
          data-control="external-agent-access-switch"
          aria-label={t('settings.externalAgent.title')}
          checked={enabled}
          disabled={saving}
          onCheckedChange={(checked) => void handleToggle(checked)}
        />
      </div>
    </div>
  );
}
