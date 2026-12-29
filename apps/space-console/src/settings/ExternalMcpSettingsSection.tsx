import {
  Activity,
  AlertCircle,
  Bot,
  Check,
  Copy,
  ExternalLink,
  LoaderCircle,
  Plug,
  RefreshCw,
  Trash2,
  Unplug,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { formatUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import {
  BUILTIN_AGENT_META,
  isBuiltinClientConfigured,
  resolveBuiltinClientState,
  TIER1_AGENT_IDS,
  type BuiltinClientId,
  type HostMcpClientStatus,
} from '../onboarding/ai-agents';
import {
  applyMcpClientsPayload,
  clearPendingCustomToken,
  refreshMcpClients,
  useMcpClientsLease,
  type CustomAgentSummary,
  type McpOsUser,
} from '../stores/mcp-clients-store';
import { Badge, Button, IconButton, useLiveAnnouncer } from '../ui';
import { ExternalAgentAccessRow } from './ExternalAgentAccessRow';

interface ExternalMcpSettingsSectionProps {
  active: boolean;
  onChanged?: () => void;
}

function clientNeedsTokenProvisionForManualCopy(client: HostMcpClientStatus): boolean {
  if (!client.manualCommand) return true;
  if (client.manualCommand.includes('<YOUR_HI0_TOKEN>')) return true;
  if (client.transport === 'stdio' && !client.manualCommand.includes('HI0_TOKEN')) return true;
  return false;
}

function formatCompactConfigPath(configPath: string): string {
  return configPath
    .replace(/^\/Users\/[^/]+(?=\/)/, '~')
    .replace(/^\/home\/[^/]+(?=\/)/, '~');
}

export function ExternalMcpSettingsSection({
  active,
  onChanged,
}: ExternalMcpSettingsSectionProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  // Fast-poll live handshake status while the user is actively viewing/connecting MCP clients
  const store = useMcpClientsLease(active, true);
  const { copiedKeys, copyKey } = useKeyedCopyFeedback(1800);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [removingCustomId, setRemovingCustomId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{
    clientId: string;
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);
  const lastAnnouncedDiscoveryErrorRef = useRef<string | null>(null);

  const discoveryError = useMemo(
    () =>
      store.error
        ? formatUserError(store.error, {
            fallbackMessage: t('settings.mcp.serviceUnavailable'),
            locale,
            context: 'connection',
          })
        : null,
    [locale, store.error, t],
  );

  useEffect(() => {
    if (!active || !store.error || !discoveryError) {
      lastAnnouncedDiscoveryErrorRef.current = null;
      return;
    }
    if (lastAnnouncedDiscoveryErrorRef.current === store.error) return;
    lastAnnouncedDiscoveryErrorRef.current = store.error;
    announce(
      `${t('settings.mcp.discoveryErrorTitle')}. ${discoveryError.message}`,
      { politeness: 'assertive' },
    );
  }, [active, announce, discoveryError, store.error, t]);

  const { detectedOrConfigured, otherClients } = useMemo(() => {
    const byId = new Map<BuiltinClientId, HostMcpClientStatus>();
    for (const c of store.clients) {
      if (c.id in BUILTIN_AGENT_META) {
        byId.set(c.id, c);
      }
    }

    const tier1Ordered = TIER1_AGENT_IDS.map((id) => byId.get(id)).filter(
      (item): item is HostMcpClientStatus => Boolean(item),
    );

    const priorityRank = (c: HostMcpClientStatus): number => {
      const state = resolveBuiltinClientState(c);
      if (state === 'connected') return 0;
      if (state === 'awaiting_handshake') return 1;
      if (c.detected) return 2;
      return 3;
    };

    const primary = tier1Ordered
      .filter((c) => c.detected || isBuiltinClientConfigured(c))
      .sort((a, b) => priorityRank(a) - priorityRank(b));

    const secondary = tier1Ordered.filter((c) => !c.detected && !isBuiltinClientConfigured(c));
    return { detectedOrConfigured: primary, otherClients: secondary };
  }, [store.clients]);

  const handleToggleClient = useCallback(
    async (client: HostMcpClientStatus) => {
      if (busyId) return;
      const configured = isBuiltinClientConfigured(client);
      const shouldInstall = !configured || Boolean(client.needsUpgrade);
      setBusyId(client.id);
      setFeedback(null);
      try {
        const res = shouldInstall
          ? await hubFetch(`/api/mcp/clients/${encodeURIComponent(client.id)}/install`, {
              method: 'POST',
            })
          : await hubFetch(`/api/mcp/clients/${encodeURIComponent(client.id)}`, {
              method: 'DELETE',
            });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          clients?: HostMcpClientStatus[];
          users?: McpOsUser[];
          error?: string;
        };
        if (!res.ok || !data.ok) {
          const fallback = shouldInstall
            ? t('settings.mcp.connectError')
            : t('settings.mcp.disconnectError');
          const formatted = formatUserError(data.error, { fallbackMessage: fallback, locale });
          setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
          announce(formatted.summary, { politeness: 'assertive' });
          return;
        }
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
      } catch (err) {
        const fallback = shouldInstall
          ? t('settings.mcp.connectError')
          : t('settings.mcp.disconnectError');
        const formatted = formatUserError(err, { fallbackMessage: fallback, locale });
        setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
        announce(formatted.summary, { politeness: 'assertive' });
      } finally {
        setBusyId(null);
      }
    },
    [announce, busyId, locale, onChanged, t],
  );

  const handleTestClient = useCallback(
    async (client: HostMcpClientStatus) => {
      if (testingId) return;
      setTestingId(client.id);
      setFeedback(null);
      try {
        const res = await hubFetch(`/api/mcp/clients/${encodeURIComponent(client.id)}/test`, {
          method: 'POST',
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          liveHandshake?: boolean;
          latencyMs?: number;
          error?: string;
        };
        if (res.ok && data.ok) {
          const ms = typeof data.latencyMs === 'number' ? data.latencyMs : 1;
          const msg = data.liveHandshake
            ? t('settings.mcp.testPassedHandshake', { ms })
            : t('settings.mcp.testPassed', { ms });
          setFeedback({ clientId: client.id, tone: 'ok', text: msg });
          announce(msg, { politeness: 'polite' });
        } else {
          const formatted = formatUserError(data.error, {
            fallbackMessage: t('settings.mcp.testFailed'),
            locale,
          });
          setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
          announce(formatted.summary, { politeness: 'assertive' });
        }
      } catch (err) {
        const formatted = formatUserError(err, {
          fallbackMessage: t('settings.mcp.testFailed'),
          locale,
        });
        setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
        announce(formatted.summary, { politeness: 'assertive' });
      } finally {
        setTestingId(null);
      }
    },
    [announce, locale, t, testingId],
  );

  const handleCopyManualConfig = useCallback(
    async (client: HostMcpClientStatus) => {
      if (copyingId) return;
      if (!clientNeedsTokenProvisionForManualCopy(client)) {
        if (await copyKey(client.id, client.manualCommand)) {
          announce(t('common.copied'), { politeness: 'polite' });
        }
        return;
      }
      setCopyingId(client.id);
      setFeedback(null);
      try {
        const res = await hubFetch(
          `/api/mcp/clients/${encodeURIComponent(client.id)}/manual-config`,
          { method: 'POST' },
        );
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          manualCommand?: string;
          clients?: HostMcpClientStatus[];
          users?: McpOsUser[];
          error?: string;
        } | null;
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        if (Array.isArray(data.clients) || Array.isArray(data.users)) {
          applyMcpClientsPayload({
            ...(Array.isArray(data.clients) ? { clients: data.clients } : {}),
            ...(Array.isArray(data.users) ? { users: data.users } : {}),
          });
        }
        const snippet = typeof data.manualCommand === 'string' ? data.manualCommand.trim() : '';
        if (
          !snippet ||
          snippet.includes('<YOUR_HI0_TOKEN>') ||
          (client.transport === 'stdio' && !snippet.includes('HI0_TOKEN'))
        ) {
          throw new Error(data.error || 'Manual setup command is missing an authenticated token');
        }
        if (await copyKey(client.id, snippet)) {
          announce(t('common.copied'), { politeness: 'polite' });
          onChanged?.();
        }
      } catch (err) {
        const formatted = formatUserError(err, {
          fallbackMessage: t('settings.externalAgent.copyError'),
          locale,
          context: 'connection',
        });
        setFeedback({ clientId: client.id, tone: 'error', text: formatted.summary });
        announce(formatted.summary, { politeness: 'assertive' });
      } finally {
        setCopyingId(null);
      }
    },
    [announce, copyKey, copyingId, locale, onChanged, t],
  );

  const handleOpenClient = useCallback(
    async (clientId: BuiltinClientId) => {
      if (openingId) return;
      const meta = BUILTIN_AGENT_META[clientId];
      const clientName = meta?.name ?? clientId;
      setOpeningId(clientId);
      setFeedback(null);
      try {
        const res = await hubFetch(`/api/mcp/clients/${encodeURIComponent(clientId)}/open`, {
          method: 'POST',
        });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          opened?: string | null;
          error?: string;
          message?: string;
        } | null;
        if (!res.ok || !data?.ok) {
          const formatted = formatUserError(data?.error || `HTTP ${res.status}`, {
            fallbackMessage: t('settings.mcp.openClientError', { name: clientName }),
            locale,
            context: 'connection',
          });
          setFeedback({ clientId, tone: 'error', text: formatted.summary });
          announce(formatted.summary, { politeness: 'assertive' });
          return;
        }
        if (!data.opened) {
          const manualHint = t('settings.mcp.openClientManualHint', { name: clientName });
          setFeedback({ clientId, tone: 'ok', text: manualHint });
          announce(manualHint, { politeness: 'polite' });
        }
      } catch (err) {
        const formatted = formatUserError(err, {
          fallbackMessage: t('settings.mcp.openClientError', { name: clientName }),
          locale,
          context: 'connection',
        });
        setFeedback({ clientId, tone: 'error', text: formatted.summary });
        announce(formatted.summary, { politeness: 'assertive' });
      } finally {
        setOpeningId(null);
      }
    },
    [announce, locale, openingId, t],
  );

  const handleRemoveCustomAgent = useCallback(
    async (user: CustomAgentSummary) => {
      if (removingCustomId) return;
      setRemovingCustomId(user.id);
      setFeedback(null);
      try {
        const res = await hubFetch(`/api/users/${encodeURIComponent(user.id)}`, {
          method: 'DELETE',
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          users?: McpOsUser[];
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          const formatted = formatUserError(data.error, {
            fallbackMessage: t('settings.mcp.deleteUserError'),
            locale,
          });
          setFeedback({ clientId: user.id, tone: 'error', text: formatted.summary });
          return;
        }
        clearPendingCustomToken(user.id);
        if (Array.isArray(data.users)) {
          applyMcpClientsPayload({ users: data.users });
        } else {
          void refreshMcpClients();
        }
        onChanged?.();
      } catch (err) {
        const formatted = formatUserError(err, {
          fallbackMessage: t('settings.mcp.deleteUserError'),
          locale,
        });
        setFeedback({ clientId: user.id, tone: 'error', text: formatted.summary });
      } finally {
        setRemovingCustomId(null);
      }
    },
    [locale, onChanged, removingCustomId, t],
  );

  const handleRefresh = useCallback(async () => {
    if (refreshing || store.loading) return;
    setRefreshing(true);
    try {
      await refreshMcpClients();
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, store.loading]);

  const handleRetryDiscovery = useCallback(async () => {
    if (refreshing || store.loading) return;
    await refreshMcpClients({ showLoading: true });
  }, [refreshing, store.loading]);

  const renderClientRow = (client: HostMcpClientStatus) => {
    const meta = BUILTIN_AGENT_META[client.id];
    if (!meta) return null;
    const state = resolveBuiltinClientState(client);
    const configured = isBuiltinClientConfigured(client);
    const isBusy = busyId === client.id;
    const isTesting = testingId === client.id;
    const isCopying = copyingId === client.id;
    const isOpening = openingId === client.id;
    const copied = Boolean(copiedKeys[client.id]);
    const rowFeedback = feedback?.clientId === client.id ? feedback : null;
    const clientContext = t('settings.actionContextSuffix', { name: meta.name });

    const statusTone =
      state === 'connected'
        ? 'success'
        : state === 'awaiting_handshake' || client.needsUpgrade
          ? 'warning'
          : 'neutral';
    const statusLabel = client.needsUpgrade
      ? t('settings.mcp.status.needsUpgrade')
      : state === 'connected'
        ? t('settings.mcp.status.connected')
        : state === 'awaiting_handshake'
          ? t('settings.mcp.status.awaitingHandshake')
          : client.detected
            ? t('settings.mcp.status.notConnected')
            : t('settings.mcp.status.notInstalled');

    return (
      <li
        key={client.id}
        className="hi0-macset__row hi0-macset__row--col"
        data-mcp-client-row={client.id}
        data-mcp-state={state}
      >
        <div className="hi0-macset__mcp-row-main">
          <div className="hi0-macset__row-left">
            <span className="hi0-macset__mcp-brand-icon" aria-hidden="true">
              <img
                src={meta.iconUrl}
                alt=""
                className={
                  meta.invertIcon
                    ? 'hi0-macset__mcp-brand-img hi0-macset__mcp-brand-img--invert'
                    : 'hi0-macset__mcp-brand-img'
                }
              />
            </span>
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title-line">
                <span className="hi0-macset__row-title">{meta.name}</span>
                <Badge size="sm" tone={statusTone}>
                  {statusLabel}
                </Badge>
              </span>
              <span
                className="hi0-macset__row-sub hi0-macset__mono hi0-macset__mcp-path"
                title={client.configPath}
              >
                {state === 'awaiting_handshake'
                  ? t(meta.connectHintKey, { name: meta.name })
                  : formatCompactConfigPath(client.configPath)}
              </span>
            </div>
          </div>

          <div className="hi0-macset__row-right hi0-macset__row-right--tight">
            {configured && !client.needsUpgrade ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={isTesting}
                  disabled={Boolean(testingId)}
                  accessibleContext={clientContext}
                  data-action="test-mcp-client"
                  onClick={() => void handleTestClient(client)}
                >
                  <Activity size={13} aria-hidden="true" />
                  <span>
                    {isTesting ? t('settings.mcp.testing') : t('settings.mcp.testConnection')}
                  </span>
                </Button>

                {state === 'awaiting_handshake' && client.detected ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={isOpening}
                    disabled={isOpening}
                    accessibleContext={clientContext}
                    data-action="open-mcp-client"
                    onClick={() => void handleOpenClient(client.id)}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t('onboarding.os.handoffOpenClient')}</span>
                  </Button>
                ) : null}

                {client.manualCommand ? (
                  <IconButton
                    size="sm"
                    variant="ghost"
                    className="hi0-macset__icon-act"
                    disabled={Boolean(copyingId)}
                    data-action="copy-client-config"
                    onClick={() => void handleCopyManualConfig(client)}
                    title={copied ? t('common.copied') : t('settings.mcp.copyManualConfig')}
                    aria-label={`${t('settings.mcp.copyManualConfig')} — ${meta.name}`}
                  >
                    {isCopying ? (
                      <LoaderCircle size={13} className="hi0-spin" aria-hidden="true" />
                    ) : copied ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <Copy size={13} aria-hidden="true" />
                    )}
                  </IconButton>
                ) : null}

                <Button
                  size="sm"
                  variant="secondary"
                  loading={isBusy}
                  disabled={Boolean(busyId)}
                  accessibleContext={clientContext}
                  data-action="disconnect-mcp-client"
                  onClick={() => void handleToggleClient(client)}
                >
                  <Unplug size={13} aria-hidden="true" />
                  <span>{t('settings.mcp.disconnectButton')}</span>
                </Button>
              </>
            ) : (
              <>
                {client.manualCommand ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={isCopying}
                    disabled={Boolean(copyingId)}
                    accessibleContext={clientContext}
                    data-action="copy-client-config"
                    onClick={() => void handleCopyManualConfig(client)}
                    title={t('settings.mcp.copyManualConfig')}
                  >
                    {copied ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <Copy size={13} aria-hidden="true" />
                    )}
                    <span>{copied ? t('common.copied') : t('settings.mcp.copyManualConfig')}</span>
                  </Button>
                ) : null}

                <Button
                  size="sm"
                  variant={client.detected || client.needsUpgrade ? 'primary' : 'secondary'}
                  loading={isBusy}
                  disabled={Boolean(busyId)}
                  accessibleContext={clientContext}
                  data-action="connect-mcp-client"
                  onClick={() => void handleToggleClient(client)}
                >
                  <Plug size={13} aria-hidden="true" />
                  <span>
                    {client.needsUpgrade
                      ? t('settings.mcp.updateConfigButton')
                      : t('settings.mcp.oneClickConnect')}
                  </span>
                </Button>
              </>
            )}
          </div>
        </div>

        {rowFeedback ? (
          <div
            className={
              rowFeedback.tone === 'error' ? 'hi0-macset__row-error' : 'hi0-macset__mcp-hint'
            }
            role={rowFeedback.tone === 'error' ? 'alert' : 'status'}
          >
            {rowFeedback.text}
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <>
      <section className="hi0-macset__section">
        <div className="hi0-macset__group">
          <ExternalAgentAccessRow active={active} onChanged={onChanged} />
        </div>
      </section>

      <section className="hi0-macset__section" data-section="mcp-clients-detected">
        <div className="hi0-macset__section-head">
          <h3 className="hi0-macset__section-label">{t('settings.mcp.detectedSection')}</h3>
          <Button
            size="sm"
            variant="ghost"
            disabled={refreshing || store.loading}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw
              size={13}
              className={refreshing || store.loading ? 'hi0-spin' : undefined}
              aria-hidden="true"
            />
            <span>{t('common.refresh')}</span>
          </Button>
        </div>
        {!store.loaded && discoveryError && detectedOrConfigured.length === 0 ? (
          <div className="hi0-macset__group">
            <div className="hi0-macset__row" data-mcp-discovery-error="true">
              <div className="hi0-macset__mcp-error-card" role="alert">
                <div className="hi0-macset__mcp-error-main">
                  <AlertCircle
                    size={18}
                    className="hi0-macset__mcp-error-icon"
                    aria-hidden="true"
                  />
                  <div className="hi0-macset__mcp-error-body">
                    <span className="hi0-macset__mcp-error-title">
                      {t('settings.mcp.discoveryErrorTitle')}
                    </span>
                    <span className="hi0-macset__mcp-error-desc">
                      {discoveryError.message}
                    </span>
                    <TechnicalDetailsDisclosure compact details={discoveryError.technicalDetail} />
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={store.loading || refreshing}
                  disabled={store.loading || refreshing}
                  data-action="retry-mcp-discovery"
                  onClick={() => void handleRetryDiscovery()}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{t('settings.mcp.retryDiscovery')}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : !store.loaded && detectedOrConfigured.length === 0 ? (
          <div className="hi0-macset__group">
            <div className="hi0-macset__row">
              <div className="hi0-macset__row-left">
                <LoaderCircle size={15} className="hi0-spin" aria-hidden="true" />
                <span className="hi0-macset__row-sub">{t('settings.mcp.testing')}</span>
              </div>
            </div>
          </div>
        ) : detectedOrConfigured.length > 0 ? (
          <ul className="hi0-macset__group" role="list">
            {store.loaded && discoveryError ? (
              <li className="hi0-macset__row" data-mcp-refresh-warning="true">
                <div className="hi0-macset__mcp-refresh-warning" role="alert">
                  <div className="hi0-macset__mcp-error-main">
                    <AlertCircle
                      size={16}
                      className="hi0-macset__mcp-error-icon"
                      aria-hidden="true"
                    />
                    <div className="hi0-macset__mcp-error-body">
                      <span className="hi0-macset__mcp-error-title">
                        {t('settings.mcp.discoveryRefreshWarning')}
                      </span>
                      <TechnicalDetailsDisclosure
                        compact
                        details={discoveryError.technicalDetail}
                      />
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={store.loading || refreshing}
                    disabled={store.loading || refreshing}
                    data-action="retry-mcp-discovery"
                    onClick={() => void handleRetryDiscovery()}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>{t('settings.mcp.retryDiscovery')}</span>
                  </Button>
                </div>
              </li>
            ) : null}
            {detectedOrConfigured.map(renderClientRow)}
          </ul>
        ) : (
          <div className="hi0-macset__group">
            {store.loaded && discoveryError ? (
              <div className="hi0-macset__row" data-mcp-refresh-warning="true">
                <div className="hi0-macset__mcp-refresh-warning" role="alert">
                  <div className="hi0-macset__mcp-error-main">
                    <AlertCircle
                      size={16}
                      className="hi0-macset__mcp-error-icon"
                      aria-hidden="true"
                    />
                    <div className="hi0-macset__mcp-error-body">
                      <span className="hi0-macset__mcp-error-title">
                        {t('settings.mcp.discoveryRefreshWarning')}
                      </span>
                      <TechnicalDetailsDisclosure
                        compact
                        details={discoveryError.technicalDetail}
                      />
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={store.loading || refreshing}
                    disabled={store.loading || refreshing}
                    data-action="retry-mcp-discovery"
                    onClick={() => void handleRetryDiscovery()}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>{t('settings.mcp.retryDiscovery')}</span>
                  </Button>
                </div>
              </div>
            ) : null}
            <div className="hi0-macset__row">
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">
                  {t('settings.mcp.noneDetectedRow')}
                </span>
                <span className="hi0-macset__row-sub">{t('settings.mcp.emptyHint')}</span>
              </div>
            </div>
          </div>
        )}
      </section>

      {store.customUsers.length > 0 ? (
        <section className="hi0-macset__section" data-section="mcp-clients-custom">
          <h3 className="hi0-macset__section-label">{t('settings.mcp.registeredSection')}</h3>
          <ul className="hi0-macset__group" role="list">
            {store.customUsers.map((user) => {
              const isRemoving = removingCustomId === user.id;
              const rowFeedback = feedback?.clientId === user.id ? feedback : null;
              const customAgentContext = t('settings.actionContextSuffix', {
                name: user.displayName,
              });
              return (
                <li
                  key={user.id}
                  className="hi0-macset__row hi0-macset__row--col"
                  data-mcp-custom-row={user.id}
                >
                  <div className="hi0-macset__mcp-row-main">
                    <div className="hi0-macset__row-left">
                      <span className="hi0-macset__mcp-brand-icon" aria-hidden="true">
                        <Bot size={16} strokeWidth={1.9} />
                      </span>
                      <div className="hi0-macset__row-text">
                        <span className="hi0-macset__row-title-line">
                          <span className="hi0-macset__row-title">{user.displayName}</span>
                          <Badge size="sm" tone={user.connected ? 'success' : 'warning'}>
                            {user.connected
                              ? t('settings.mcp.status.connected')
                              : t('settings.mcp.status.awaitingHandshake')}
                          </Badge>
                        </span>
                        <span className="hi0-macset__row-sub hi0-macset__mono">{user.id}</span>
                      </div>
                    </div>
                    <div className="hi0-macset__row-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={isRemoving}
                        disabled={Boolean(removingCustomId)}
                        accessibleContext={customAgentContext}
                        data-action="remove-custom-mcp-user"
                        onClick={() => void handleRemoveCustomAgent(user)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        <span>{t('settings.mcp.deleteUserButton')}</span>
                      </Button>
                    </div>
                  </div>
                  {rowFeedback ? (
                    <div className="hi0-macset__row-error" role="alert">
                      {rowFeedback.text}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {otherClients.length > 0 ? (
        <section className="hi0-macset__section" data-section="mcp-clients-other">
          <h3 className="hi0-macset__section-label">{t('settings.mcp.customAddLabel')}</h3>
          <ul className="hi0-macset__group" role="list">
            {otherClients.map(renderClientRow)}
          </ul>
        </section>
      ) : null}
    </>
  );
}
