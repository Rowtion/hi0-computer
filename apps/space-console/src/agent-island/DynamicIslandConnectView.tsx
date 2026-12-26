import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Bot,
  Check,
  ChevronLeft,
  Copy,
  LoaderCircle,
  Plus,
  RotateCw,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { Hi0ComputerMark } from '../components/Hi0BootLogo';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { hubFetch } from '../lib/hub-auth';
import { Button, ChromeButton, useLiveAnnouncer } from '../ui';
import { registerDynamicIslandConnectView } from './connect-view-registry';
import {
  applyMcpClientsPayload,
  cachePendingCustomToken,
  clearPendingCustomToken,
  getPendingCustomToken,
  useMcpClientsLease,
  type CustomAgentSummary,
  type McpOsUser,
} from '../stores/mcp-clients-store';
import {
  BUILTIN_AGENT_META,
  isBuiltinClientConfigured,
  resolveBuiltinClientState,
  resolveBuiltinClientStatus,
  selectDetectedBuiltinClients,
  type AgentConnectionState,
  type BuiltinClientId,
  type HostMcpClientStatus,
} from '../onboarding/ai-agents';
import { buildCustomAgentConnectPrompt } from '../onboarding/custom-agent-prompt';

export type IslandCustomAgentUser = CustomAgentSummary;

export interface DynamicIslandConnectViewProps {
  clients: HostMcpClientStatus[];
  customUsers: IslandCustomAgentUser[];
  onClose: () => void;
  onManageInSettings?: () => void;
  onAgentChanged?: () => void;
  /** When embedded inside AgentActivityDrawer's unified toolbar, suppress the duplicate top status/close row in grid view. */
  hideHeaderBar?: boolean;
}

function resolveOrbToneClass(avClass?: string): string {
  if (avClass === 'hi0-ob-av-claude') return 'hi0-di-orb--claude';
  if (avClass === 'hi0-ob-av-light') return 'hi0-di-orb--light';
  return 'hi0-di-orb--dark';
}

export function DynamicIslandConnectView({
  clients: propClients,
  customUsers: propCustomUsers,
  onClose,
  onManageInSettings,
  onAgentChanged,
  hideHeaderBar = false,
}: DynamicIslandConnectViewProps) {
  const { t, tp, locale } = useI18n();
  const { announce } = useLiveAnnouncer();

  const [subView, setSubView] = useState<'grid' | 'custom'>('grid');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [hintText, setHintText] = useState<string>('');
  const [hintTone, setHintTone] = useState<'idle' | 'ok' | 'error'>('idle');
  const [focusedClientId, setFocusedClientId] = useState<BuiltinClientId | null>(null);

  const [creatingCustom, setCreatingCustom] = useState(false);
  const [discardingCustom, setDiscardingCustom] = useState(false);
  const [activeCustomUserId, setActiveCustomUserId] = useState<string | null>(null);
  const {
    copied: copiedJson,
    copy: copyJsonPrompt,
    reset: resetCopiedJson,
  } = useCopyFeedback(1600);
  const [customError, setCustomError] = useState<string | null>(null);

  // Share ONE store across the app: fast-poll while the connect popover is open so
  // status badges flip to Connected immediately when `lastSeenAt` arrives.
  const store = useMcpClientsLease(true, true);
  const localClients = store.loaded ? store.clients : propClients;
  const localCustomUsers = store.loaded ? store.customUsers : propCustomUsers;

  const detectedClients = useMemo(
    () => selectDetectedBuiltinClients(localClients, { connectedFirst: true }),
    [localClients],
  );

  const connectedCount = useMemo(() => {
    const builtinConn = localClients.filter(
      (c) => resolveBuiltinClientState(c) === 'connected',
    ).length;
    const customConn = localCustomUsers.filter((u) => u.enabled && Boolean(u.connected)).length;
    return builtinConn + customConn;
  }, [localClients, localCustomUsers]);

  const awaitingHandshakeCount = useMemo(() => {
    const builtinAwaiting = localClients.filter(
      (c) => resolveBuiltinClientState(c) === 'awaiting_handshake',
    ).length;
    const customAwaiting = localCustomUsers.filter(
      (u) => u.enabled && !Boolean(u.connected),
    ).length;
    return builtinAwaiting + customAwaiting;
  }, [localClients, localCustomUsers]);

  const hasAnyAgent = connectedCount > 0 || awaitingHandshakeCount > 0;

  const activePreviewId: BuiltinClientId | null = useMemo(() => {
    if (focusedClientId && focusedClientId in BUILTIN_AGENT_META) return focusedClientId;
    const firstLive = detectedClients.find((c) => resolveBuiltinClientState(c) === 'connected');
    if (firstLive) return firstLive.id;
    const firstAwaiting = detectedClients.find(
      (c) => resolveBuiltinClientState(c) === 'awaiting_handshake',
    );
    if (firstAwaiting) return firstAwaiting.id;
    return null;
  }, [detectedClients, focusedClientId]);

  const activePreviewMeta = activePreviewId ? BUILTIN_AGENT_META[activePreviewId] : null;
  const totalOrbs = detectedClients.length + localCustomUsers.length + 1;
  const gridLayout = totalOrbs <= 4 ? 'row' : totalOrbs <= 6 ? 'three' : 'four';
  const scrollable = totalOrbs > 8;

  async function handleToggleClient(client: HostMcpClientStatus) {
    if (busyId) return;
    setBusyId(client.id);
    setFocusedClientId(client.id);
    setHintTone('idle');
    setHintText('');
    const configured = isBuiltinClientConfigured(client);
    try {
      const res = configured
        ? await hubFetch(`/api/mcp/clients/${encodeURIComponent(client.id)}`, { method: 'DELETE' })
        : await hubFetch(`/api/mcp/clients/${encodeURIComponent(client.id)}/install`, {
            method: 'POST',
          });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        clients?: HostMcpClientStatus[];
        users?: McpOsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setHintTone('error');
        setHintText(data.error || t('drawer.connect.error'));
        return;
      }
      if (Array.isArray(data.clients) || Array.isArray(data.users)) {
        applyMcpClientsPayload({
          ...(Array.isArray(data.clients) ? { clients: data.clients } : {}),
          ...(Array.isArray(data.users) ? { users: data.users } : {}),
        });
      }
      if (!configured) {
        const meta = BUILTIN_AGENT_META[client.id];
        if (meta) {
          setHintTone('ok');
          setHintText(
            `${t(meta.openTipKey, { name: meta.name })} · ${t(meta.connectHintKey, { name: meta.name })}`,
          );
        }
      }
      onAgentChanged?.();
    } catch {
      setHintTone('error');
      setHintText(t('drawer.connect.error'));
    } finally {
      setBusyId(null);
    }
  }

  async function openNewCustomAgent() {
    if (creatingCustom) return;
    setSubView('custom');
    setCustomError(null);
    setActiveCustomUserId(null);
    resetCopiedJson();
    setCreatingCustom(true);
    try {
      const res = await hubFetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoName: true }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        user?: { id: string; displayName: string; color: string; enabled: boolean; lastSeenAt?: number | null };
        token?: string;
        users?: McpOsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok || !data.user || !data.token) {
        setCustomError(data.error || t('drawer.connect.error'));
        return;
      }
      cachePendingCustomToken(data.user.id, data.token);
      if (Array.isArray(data.users)) {
        applyMcpClientsPayload({ users: data.users });
      }
      setActiveCustomUserId(data.user.id);
      onAgentChanged?.();
    } catch {
      setCustomError(t('drawer.connect.error'));
    } finally {
      setCreatingCustom(false);
    }
  }

  async function handleDiscardCustomSlot(userId: string) {
    if (discardingCustom || creatingCustom) return;
    setDiscardingCustom(true);
    setCustomError(null);
    try {
      const res = await hubFetch(`/api/users/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        users?: McpOsUser[];
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        setCustomError(data.error || t('drawer.connect.error'));
        return;
      }
      clearPendingCustomToken(userId);
      if (Array.isArray(data.users)) {
        applyMcpClientsPayload({ users: data.users });
      }
      setActiveCustomUserId(null);
      setSubView('grid');
      onAgentChanged?.();
    } catch {
      setCustomError(t('drawer.connect.error'));
    } finally {
      setDiscardingCustom(false);
    }
  }

  async function handleRegenerateCustomToken(userId: string) {
    if (creatingCustom || discardingCustom) return;
    setCreatingCustom(true);
    setCustomError(null);
    try {
      const rotateRes = await hubFetch(
        `/api/users/${encodeURIComponent(userId)}/rotate-token`,
        { method: 'POST' },
      );
      const rotateData = (await rotateRes.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        token?: string;
        users?: McpOsUser[];
        error?: string;
      };
      if (!rotateRes.ok || !rotateData.ok || !rotateData.token) {
        setCustomError(rotateData.error || t('drawer.connect.error'));
        return;
      }
      cachePendingCustomToken(userId, rotateData.token);
      if (Array.isArray(rotateData.users)) {
        applyMcpClientsPayload({ users: rotateData.users });
      }
      const nextPrompt = buildCustomAgentConnectPrompt({
        token: rotateData.token,
        includeToken: true,
        locale,
      });
      if (await copyJsonPrompt(nextPrompt)) {
        announce(t('common.copied'), { politeness: 'polite' });
      }
      onAgentChanged?.();
    } catch {
      setCustomError(t('drawer.connect.error'));
    } finally {
      setCreatingCustom(false);
    }
  }

  const activeCustomUser = activeCustomUserId
    ? localCustomUsers.find((u) => u.id === activeCustomUserId) ?? null
    : null;
  const customHandshakeConnected = Boolean(activeCustomUser?.connected);
  const customToken =
    activeCustomUserId && !customHandshakeConnected
      ? getPendingCustomToken(activeCustomUserId)
      : null;

  const customSnippet = useMemo(() => {
    if (!customToken && !activeCustomUserId) return null;
    return buildCustomAgentConnectPrompt({
      token: customToken,
      includeToken: Boolean(customToken),
      locale,
    });
  }, [activeCustomUserId, customToken, locale]);

  async function handleCopySnippet() {
    if (!customSnippet) return;
    if (await copyJsonPrompt(customSnippet)) {
      announce(t('common.copied'), { politeness: 'polite' });
    }
  }

  const activeCustomUserForAnnounce = activeCustomUserId
    ? localCustomUsers.find((u) => u.id === activeCustomUserId) ?? null
    : null;
  const customHandshakeConnectedForAnnounce = Boolean(activeCustomUserForAnnounce?.connected);
  const lastHandshakeStateRef = useRef<string | null>(null);

  useEffect(() => {
    if (customError) {
      announce(customError, { politeness: 'assertive' });
    }
  }, [announce, customError]);

  useEffect(() => {
    if (hintTone === 'error' && hintText) {
      announce(hintText, { politeness: 'assertive' });
    }
  }, [announce, hintText, hintTone]);

  useEffect(() => {
    if (subView !== 'custom' || !customSnippet) {
      lastHandshakeStateRef.current = null;
      return;
    }
    const nextKey = `${activeCustomUserId ?? 'custom'}:${customHandshakeConnectedForAnnounce ? 'connected' : 'awaiting'}`;
    if (lastHandshakeStateRef.current === nextKey) return;
    lastHandshakeStateRef.current = nextKey;
    announce(
      customHandshakeConnectedForAnnounce
        ? t('settings.mcp.status.connected')
        : t('settings.mcp.status.awaitingHandshake'),
      { politeness: 'polite', dedupeKey: `connect-handshake:${nextKey}` },
    );
  }, [activeCustomUserId, announce, customHandshakeConnectedForAnnounce, customSnippet, subView, t]);

  if (subView === 'custom') {
    const customHeading =
      activeCustomUser && !activeCustomUser.autoNamePending
        ? activeCustomUser.displayName
        : t('drawer.connect.customTitle');

    return (
      <div className="hi0-di-custom">
        <div className="hi0-di-connect__bar">
          <ChromeButton
            type="button"
            className="hi0-di-connect__back"
            onClick={() => {
              setSubView('grid');
              setCustomError(null);
              setActiveCustomUserId(null);
            }}
          >
            <ChevronLeft size={14} strokeWidth={2} aria-hidden="true" />
            <span>{t('drawer.connect.customBack')}</span>
          </ChromeButton>
          {!hideHeaderBar ? (
            <ChromeButton
              type="button"
              className="hi0-di-micro-btn"
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <X size={12.5} aria-hidden="true" />
            </ChromeButton>
          ) : (
            <span />
          )}
        </div>

        <h3 className="hi0-di-custom__title">{customHeading}</h3>

        {customError ? (
          <p className="hi0-di-connect__hint" data-tone="error">
            {customError}
          </p>
        ) : null}

        {customSnippet ? (
          <div className="hi0-di-custom__code">
            <div className="hi0-di-custom__code-head">
              <span
                className="hi0-di-custom__status"
                data-connected={customHandshakeConnected}
              >
                {customHandshakeConnected ? (
                  <>
                    <span className="hi0-di-status-dot" data-tone="ready" aria-hidden="true" />
                    <span>{t('settings.mcp.status.connected')}</span>
                  </>
                ) : (
                  <>
                    <LoaderCircle size={11} className="hi0-di-spin-icon" aria-hidden="true" />
                    <span>{t('settings.mcp.status.awaitingHandshake')}</span>
                  </>
                )}
              </span>
              {!customHandshakeConnected ? (
                customToken ? (
                  <ChromeButton
                    type="button"
                    className="hi0-di-custom__copy"
                    onClick={handleCopySnippet}
                  >
                    {copiedJson ? (
                      <Check size={11} aria-hidden="true" />
                    ) : (
                      <Copy size={11} aria-hidden="true" />
                    )}
                    <span>{copiedJson ? t('common.copied') : t('drawer.connect.customCopyJson')}</span>
                  </ChromeButton>
                ) : activeCustomUserId ? (
                  <ChromeButton
                    type="button"
                    className="hi0-di-custom__copy"
                    disabled={creatingCustom || discardingCustom}
                    onClick={() => void handleRegenerateCustomToken(activeCustomUserId)}
                  >
                    {creatingCustom ? (
                      <LoaderCircle size={11} className="hi0-di-spin-icon" aria-hidden="true" />
                    ) : (
                      <RotateCw size={11} aria-hidden="true" />
                    )}
                    <span>{t('drawer.connect.customRegenerate')}</span>
                  </ChromeButton>
                ) : null
              ) : null}
            </div>
            {!customHandshakeConnected && !customToken && activeCustomUserId ? (
              <p className="hi0-di-custom__warn" role="status">
                {t('drawer.connect.customRegenerateWarning')}
              </p>
            ) : null}
            {!customHandshakeConnected ? (
              <pre
                className="hi0-di-custom__prompt"
              >
                {customSnippet}
              </pre>
            ) : null}
          </div>
        ) : creatingCustom ? (
          <div className="hi0-di-custom__code">
            <div className="hi0-di-custom__code-head">
              <span className="hi0-di-custom__status">
                <LoaderCircle size={11} className="hi0-di-spin-icon" aria-hidden="true" />
                <span>{t('settings.mcp.status.awaitingHandshake')}</span>
              </span>
            </div>
          </div>
        ) : null}

        <div className="hi0-di-connect__foot">
          {!customHandshakeConnected && activeCustomUserId ? (
            <ChromeButton
              type="button"
              className="hi0-di-custom__discard"
              data-action="discard-custom-slot"
              disabled={discardingCustom || creatingCustom}
              onClick={() => void handleDiscardCustomSlot(activeCustomUserId)}
            >
              {discardingCustom ? (
                <LoaderCircle size={11} className="hi0-di-spin-icon" aria-hidden="true" />
              ) : (
                <Trash2 size={11} aria-hidden="true" />
              )}
              <span>{t('drawer.connect.customDiscard')}</span>
            </ChromeButton>
          ) : onManageInSettings ? (
            <Button
              variant="ghost"
              size="sm"
              className="hi0-di-connect__manage"
              onClick={() => {
                onClose();
                onManageInSettings();
              }}
            >
              <Settings size={13.5} aria-hidden="true" />
              <span>{t('drawer.connect.manageInSettings')}</span>
            </Button>
          ) : (
            <span />
          )}
          <ChromeButton
            type="button"
            className="hi0-di-connect__done"
            data-variant={hasAnyAgent ? 'done' : 'skip'}
            onClick={onClose}
          >
            {hasAnyAgent ? t('drawer.connect.done') : t('drawer.connect.skip')}
          </ChromeButton>
        </div>
      </div>
    );
  }

  return (
    <div className="hi0-di-connect" data-embedded={hideHeaderBar ? 'true' : undefined}>
      {!hideHeaderBar ? (
        <div className="hi0-di-connect__bar">
          <span className="hi0-di-connect__status">
            <span
              className="hi0-di-status-dot"
              data-tone={
                connectedCount > 0 ? 'ready' : awaitingHandshakeCount > 0 ? 'warn' : 'red'
              }
              aria-hidden="true"
            />
            <span>
              {connectedCount > 0
                ? tp('drawer.connect.tagConnected', connectedCount)
                : awaitingHandshakeCount > 0
                  ? t('settings.mcp.status.awaitingHandshake')
                  : t('drawer.state.unconnected')}
            </span>
          </span>
          <ChromeButton
            type="button"
            className="hi0-di-micro-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={12.5} aria-hidden="true" />
          </ChromeButton>
        </div>
      ) : null}

      <div className="hi0-di-bridge" aria-hidden="true">
        <div className="hi0-di-bridge-tile hi0-di-bridge-tile--brand">
          <Hi0ComputerMark style={{ height: 24, width: 24 }} />
        </div>
        <span className="hi0-di-bridge-line" data-connected={connectedCount > 0} aria-hidden="true" />
        {activePreviewMeta ? (
          <div className={`hi0-di-bridge-tile ${resolveOrbToneClass(activePreviewMeta.avClass)}`}>
            <img
              src={activePreviewMeta.iconUrl}
              alt=""
              className={
                activePreviewMeta.invertIcon
                  ? 'hi0-di-orb-img hi0-di-orb-img--invert'
                  : 'hi0-di-orb-img'
              }
              draggable={false}
            />
          </div>
        ) : (
          <div className="hi0-di-bridge-tile hi0-di-bridge-tile--generic">
            <Bot size={22} strokeWidth={1.75} aria-hidden="true" />
          </div>
        )}
      </div>

      <h2 className="hi0-di-connect__title">{t('drawer.connect.title')}</h2>
      <p className="hi0-di-connect__sub">
        {detectedClients.length > 0
          ? tp('drawer.connect.subDetected', detectedClients.length)
          : t('drawer.connect.subEmpty')}
      </p>

      <div className="hi0-di-orb-viewport" data-scrollable={scrollable}>
        <div className="hi0-di-orb-grid" data-layout={gridLayout}>
          {detectedClients.map((client) => {
            const meta = BUILTIN_AGENT_META[client.id];
            const isBusy = busyId === client.id;
            const state = resolveBuiltinClientState(client);
            const isConnected = state === 'connected';
            const isAwaiting = state === 'awaiting_handshake';
            const needsUpgrade = resolveBuiltinClientStatus(client) === 'upgrade';
            const statusText = needsUpgrade
              ? t('onboarding.os.connectStatusUpgrade')
              : isConnected
                ? t('settings.mcp.status.connected')
                : isAwaiting
                  ? t('settings.mcp.status.awaitingHandshake')
                  : t('settings.mcp.status.notConnected');
            return (
              <ChromeButton
                key={client.id}
                type="button"
                className="hi0-di-orb-item"
                data-state={state}
                data-connected={isConnected}
                data-upgrade={needsUpgrade ? 'true' : undefined}
                disabled={Boolean(busyId) && !isBusy}
                title={`${meta?.name || client.name} · ${statusText}`}
                onMouseEnter={() => setFocusedClientId(client.id)}
                onMouseLeave={() => {
                  if (!busyId) setFocusedClientId((prev) => (prev === client.id ? null : prev));
                }}
                onFocus={() => setFocusedClientId(client.id)}
                onBlur={() => {
                  if (!busyId) setFocusedClientId((prev) => (prev === client.id ? null : prev));
                }}
                onClick={() => void handleToggleClient(client)}
              >
                <span className={`hi0-di-orb-circle ${resolveOrbToneClass(meta?.avClass)}`}>
                  {isBusy ? (
                    <LoaderCircle size={18} className="hi0-di-spin-icon" aria-hidden="true" />
                  ) : meta ? (
                    <img
                      src={meta.iconUrl}
                      alt=""
                      className={
                        meta.invertIcon ? 'hi0-di-orb-img hi0-di-orb-img--invert' : 'hi0-di-orb-img'
                      }
                      draggable={false}
                      aria-hidden="true"
                    />
                  ) : null}
                  {needsUpgrade ? (
                    <span
                      className="hi0-di-orb-badge hi0-di-orb-badge--upgrade"
                      aria-hidden="true"
                    >
                      <ArrowUp size={10} strokeWidth={3} />
                    </span>
                  ) : (
                    <span className="hi0-di-orb-badge" data-state={state} aria-hidden="true">
                      {isAwaiting ? (
                        <LoaderCircle size={9.5} className="hi0-di-spin-icon" strokeWidth={2.6} />
                      ) : (
                        <Check size={10} strokeWidth={3} />
                      )}
                    </span>
                  )}
                </span>
                <span className="hi0-di-orb-name">{meta?.name || client.name}</span>
                {needsUpgrade ? (
                  <span className="hi0-di-orb-upgrade-tag">
                    {t('onboarding.os.connectStatusUpgrade')}
                  </span>
                ) : isAwaiting ? (
                  <span className="hi0-di-orb-state" data-state="awaiting_handshake">
                    {t('settings.mcp.status.awaitingHandshake')}
                  </span>
                ) : null}
              </ChromeButton>
            );
          })}

          {localCustomUsers.map((u) => {
            const isConnected = u.enabled && Boolean(u.connected);
            const state: AgentConnectionState = isConnected ? 'connected' : 'awaiting_handshake';
            const isAwaiting = state === 'awaiting_handshake';
            return (
              <ChromeButton
                key={u.id}
                type="button"
                className="hi0-di-orb-item"
                data-state={state}
                data-connected={isConnected}
                onClick={() => {
                  setCustomError(null);
                  setActiveCustomUserId(u.id);
                  setSubView('custom');
                }}
              >
                <span
                  className="hi0-di-orb-circle hi0-di-orb--custom"
                  style={u.color ? { background: u.color } : undefined}
                >
                  <span className="hi0-di-orb-initials" aria-hidden="true">
                    {(u.displayName.trim().slice(0, 2) || 'AI').toUpperCase()}
                  </span>
                  <span className="hi0-di-orb-badge" data-state={state} aria-hidden="true">
                    {isAwaiting ? (
                      <LoaderCircle size={9.5} className="hi0-di-spin-icon" strokeWidth={2.6} />
                    ) : (
                      <Check size={10} strokeWidth={3} />
                    )}
                  </span>
                </span>
                <span className="hi0-di-orb-name">{u.displayName}</span>
                {isAwaiting ? (
                  <span className="hi0-di-orb-state" data-state="awaiting_handshake">
                    {t('settings.mcp.status.awaitingHandshake')}
                  </span>
                ) : null}
              </ChromeButton>
            );
          })}

          <ChromeButton
            type="button"
            className="hi0-di-orb-item"
            disabled={creatingCustom}
            onClick={() => void openNewCustomAgent()}
          >
            <span className="hi0-di-orb-circle hi0-di-orb--add" aria-hidden="true">
              <Plus size={19} strokeWidth={2} />
            </span>
            <span className="hi0-di-orb-name">{t('drawer.connect.customOrb')}</span>
          </ChromeButton>
        </div>
      </div>

      {hintText ? (
        <p className="hi0-di-connect__hint" data-tone={hintTone}>
          {hintText}
        </p>
      ) : null}

      <div className="hi0-di-connect__foot">
        {onManageInSettings ? (
          <Button
            variant="ghost"
            size="sm"
            className="hi0-di-connect__manage"
            onClick={() => {
              onClose();
              onManageInSettings();
            }}
          >
            <Settings size={13.5} aria-hidden="true" />
            <span>{t('drawer.connect.manageInSettings')}</span>
          </Button>
        ) : (
          <span />
        )}
        <ChromeButton
          type="button"
          className="hi0-di-connect__done"
          data-variant={hasAnyAgent ? 'done' : 'skip'}
          onClick={onClose}
        >
          {hasAnyAgent ? t('drawer.connect.done') : t('drawer.connect.skip')}
        </ChromeButton>
      </div>
    </div>
  );
}

registerDynamicIslandConnectView(DynamicIslandConnectView);
