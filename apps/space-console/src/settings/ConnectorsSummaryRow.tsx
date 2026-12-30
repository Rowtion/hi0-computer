import { ChevronRight, Plug } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { Badge, ChromeButton } from '../ui';

interface ConnectorsSummary {
  connectedCount: number;
  pendingApprovalsCount: number;
}

interface ConnectorsStatusSummaryResponse {
  ok?: unknown;
  github?: { connected?: unknown } | null;
  slack?: { connected?: unknown } | null;
  telegram?: { connected?: unknown } | null;
  pendingApprovalsCount?: unknown;
}

export function parseConnectorsSummary(payload: unknown): ConnectorsSummary | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as ConnectorsStatusSummaryResponse;
  if (data.ok !== true) return null;

  const connectedCount = [
    data.github?.connected === true,
    data.slack?.connected === true,
    data.telegram?.connected === true,
  ].filter(Boolean).length;

  const rawPending = data.pendingApprovalsCount;
  const pendingApprovalsCount =
    typeof rawPending === 'number' && Number.isFinite(rawPending) && rawPending > 0
      ? Math.floor(rawPending)
      : 0;

  return { connectedCount, pendingApprovalsCount };
}

interface ConnectorsSummaryRowProps {
  active: boolean;
  onOpen: () => void;
}

export function ConnectorsSummaryRow({ active, onOpen }: ConnectorsSummaryRowProps) {
  const { t } = useI18n();
  const [summary, setSummary] = useState<ConnectorsSummary | null>(null);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    void hubFetch('/api/connectors/status')
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((payload: unknown) => {
        if (cancelled) return;
        setSummary(parseConnectorsSummary(payload));
      })
      .catch(() => {
        if (!cancelled) {
          setSummary(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [active]);

  return (
    <ChromeButton
      type="button"
      className="hi0-macset__row hi0-macset__row--drill"
      data-route-link="connectors"
      onClick={onOpen}
    >
      <span className="hi0-macset__row-left">
        <span className="hi0-macset__row-icon" aria-hidden="true">
          <Plug size={17} strokeWidth={1.9} />
        </span>
        <span className="hi0-macset__row-text">
          <span className="hi0-macset__row-title">
            {t('settings.connectors.rowTitle')}
          </span>
          <span className="hi0-macset__row-sub">
            {t('settings.connectors.rowDesc')}
          </span>
        </span>
      </span>
      <span className="hi0-macset__row-right">
        {summary && summary.pendingApprovalsCount > 0 ? (
          <Badge size="sm" tone="warning" data-testid="connectors-pending-badge">
            {t('settings.connectors.approvals.pendingBadge', {
              count: summary.pendingApprovalsCount,
            })}
          </Badge>
        ) : null}
        {summary ? (
          <span data-testid="connectors-status-summary">
            {summary.connectedCount > 0
              ? t('settings.connectors.connectedCount', { count: summary.connectedCount })
              : t('settings.connectors.notConnected')}
          </span>
        ) : null}
        <ChevronRight size={15} aria-hidden="true" />
      </span>
    </ChromeButton>
  );
}
