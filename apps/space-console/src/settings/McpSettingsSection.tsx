import {
  Check,
  ChevronLeft,
  Copy,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCw,
  Trash2,
  Unplug,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import {
  applyMcpClientsPayload,
  refreshMcpClients,
  useMcpClientsLease,
  type McpOsUser,
} from '../stores/mcp-clients-store';
import { Alert, Badge, Button, Switch } from '../ui';
import {
  BUILTIN_AGENT_META,
  isBuiltinClientId,
  type BuiltinClientId,
  type HostMcpClientStatus,
} from '../onboarding/ai-agents';
import {
  buildCustomAgentConnectPrompt,
} from '../onboarding/custom-agent-prompt';
import './mcp-flow.css';

export interface McpSettingsSectionProps {
  settingsOpen: boolean;
  onChanged?: () => void;
}

type DetailSelection =
  | { kind: 'builtin'; clientId: BuiltinClientId }
  | { kind: 'custom-user'; userId: string }
  | null;

function AgentOrb({
  clientId,
  customName,
  customColor,
  size = 'md',
  connected = false,
  awaiting = false,
  disabled = false,
}: {
  clientId?: BuiltinClientId;
  customName?: string;
  customColor?: string;
  size?: 'md' | 'lg';
  connected?: boolean;
  awaiting?: boolean;
  disabled?: boolean;
}) {
  const meta = clientId ? BUILTIN_AGENT_META[clientId] : null;
  const avClass = meta ? meta.avClass : 'hi0-ob-av-custom';

  return (
    <span
      className={`hi0-ai-orb hi0-ai-orb--${size} ${avClass}`}
      style={!meta && customColor ? { background: customColor } : undefined}
      data-disabled={disabled}
    >
      {meta ? (
        <img
          src={meta.iconUrl}
          alt=""
          loading="lazy"
          decoding="async"
          className={
            meta.invertIcon
              ? 'hi0-ob-brand-icon hi0-ob-brand-icon--invert'
              : 'hi0-ob-brand-icon'
          }
          draggable={false}
          aria-hidden="true"
        />
      ) : (
        <span className="hi0-ai-orb__initials" aria-hidden="true">
          {(customName?.trim().slice(0, 2) || 'AI').toUpperCase()}
        </span>
      )}
      {connected ? (
        <span className="hi0-ai-orb__badge hi0-ai-orb__badge--live" aria-hidden="true">
          <Check size={size === 'lg' ? 12 : 10} strokeWidth={3} />
        </span>
      ) : awaiting ? (
        <span className="hi0-ai-orb__badge hi0-ai-orb__badge--wait" aria-hidden="true" />
      ) : null}
    </span>
  );
}

export function McpSettingsSection({
  settingsOpen,
  onChanged,
}: McpSettingsSectionProps) {
  const { t, locale } = useI18n();
  const [selection, setSelection] = useState<DetailSelection>(null);
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const [revealedToken, setRevealedToken] = useState<{ userId: string; token: string } | null>(
    null,
  );
  const [copiedTokenUser, setCopiedTokenUser] = useState<string | null>(null);
  const [copiedPromptUser, setCopiedPromptUser] = useState<string | null>(null);
  const [copiedManualClient, setCopiedManualClient] = useState<string | null>(null);
  const [testingClientId, setTestingClientId] = useState<string | null>(null);
  const [testResultByClient, setTestResultByClient] = useState<
    Record<
      string,
      {
        ok: boolean;
        liveHandshake?: boolean;
        latencyMs?: number;
        error?: string;
      }
    >
  >({});

  const [creatingCustom, setCreatingCustom] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ephemeralCustomRef = useRef<{ userId: string; copied: boolean } | null>(null);

  // Determine whether we are awaiting a custom agent handshake so the shared store can fast-poll.
  const storePreview = useMcpClientsLease(settingsOpen, false);
  const osUserById = useMemo(
    () => new Map(storePreview.users.map((u) => [u.id, u])),
    [storePreview.users],
  );
  const awaitingSelectedCustomUser = Boolean(
    settingsOpen &&
      selection?.kind === 'custom-user' &&
      osUserById.get(selection.userId)?.enabled &&
      !osUserById.get(selection.userId)?.lastSeenAt,
  );
  // Upgrade lease to fast polling only while awaiting handshake
  useMcpClientsLease(awaitingSelectedCustomUser, true);

  const hostClients = storePreview.clients;
  const osUsers = storePreview.users;
  const loading = storePreview.loading;

  const osUserByIdRef = useRef(osUserById);
  osUserByIdRef.current = osUserById;

  function cleanupUnusedEphemeralCustomUser() {
    const eph = ephemeralCustomRef.current;
    ephemeralCustomRef.current = null;
    if (!eph || eph.copied) return;
    const match = osUserByIdRef.current.get(eph.userId);
    if (match?.lastSeenAt) return;
    void hubFetch(`/api/users/${encodeURIComponent(eph.userId)}`, { method: 'DELETE' })
      .then((res) => res.json().catch(() => null))
      .then((data) => {
        if (data && typeof data === 'object' && 'users' in data) {
          applyMcpClientsPayload(data as { users?: McpOsUser[] });
          onChanged?.();
        }
      })
      .catch(() => null);
  }

  useEffect(() => {
    if (!settingsOpen) {
      cleanupUnusedEphemeralCustomUser();
      setSelection(null);
      setError(null);
      setRevealedToken(null);
      setTestResultByClient({});
      return;
    }
    setError(null);
  }, [settingsOpen]);

  useEffect(() => {
    return () => {
      cleanupUnusedEphemeralCustomUser();
    };
  }, []);

  async function handleHostClientToggle(client: HostMcpClientStatus) {
    setBusyClientId(client.id);
    setError(null);
    try {
      const res = client.connected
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
        setError(
          data.error ??
            (client.connected ? t('settings.mcp.disconnectError') : t('settings.mcp.connectError')),
        );
        return;
      }
      applyMcpClientsPayload(data);
      setTestResultByClient((prev) => {
        const next = { ...prev };
        delete next[client.id];
        return next;
      });
      onChanged?.();
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setBusyClientId(null);
    }
  }

  async function handleTestClientConnection(clientId: string) {
    setTestingClientId(clientId);
    setError(null);
    try {
      const res = await hubFetch(`/api/mcp/clients/${encodeURIComponent(clientId)}/test`, {
        method: 'POST',
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        liveHandshake?: boolean;
        latencyMs?: number;
        error?: string;
      };
      setTestResultByClient((prev) => ({
        ...prev,
        [clientId]: {
          ok: Boolean(res.ok && data.ok),
          liveHandshake: Boolean(data.liveHandshake),
          latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : undefined,
          error: data.error,
        },
      }));
    } catch {
      setTestResultByClient((prev) => ({
        ...prev,
        [clientId]: {
          ok: false,
          error: t('settings.mcp.serviceUnavailable'),
        },
      }));
    } finally {
      setTestingClientId(null);
    }
  }

  async function handleUserUpdate(user: McpOsUser, patch: { enabled?: boolean }) {
    setBusyUserId(user.id);
    setError(null);
    try {
      const res = await hubFetch(`/api/users/${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        users?: McpOsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error ?? t('settings.mcp.updatePermissionsError'));
        return;
      }
      applyMcpClientsPayload(data);
      setTestResultByClient((prev) => {
        const next = { ...prev };
        delete next[user.id];
        return next;
      });
      onChanged?.();
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setBusyUserId(null);
    }
  }

  async function requestFreshToken(userId: string): Promise<string | null> {
    const res = await hubFetch(`/api/users/${encodeURIComponent(userId)}/rotate-token`, {
      method: 'POST',
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as {
      ok?: boolean;
      token?: string;
      users?: McpOsUser[];
      error?: string;
    };
    if (!res.ok || !data.ok || !data.token) {
      setError(data.error ?? t('settings.mcp.rotateTokenError'));
      return null;
    }
    applyMcpClientsPayload(data);
    setRevealedToken({ userId, token: data.token });
    return data.token;
  }

  function copyPromptForUser(userId: string, token: string): void {
    if (ephemeralCustomRef.current?.userId === userId) {
      ephemeralCustomRef.current.copied = true;
    }
    const prompt = buildCustomAgentConnectPrompt({ token, includeToken: true, locale });
    void navigator.clipboard?.writeText(prompt).catch(() => null);
    setCopiedPromptUser(userId);
    window.setTimeout(() => setCopiedPromptUser((prev) => (prev === userId ? null : prev)), 1800);
  }

  async function handleRotateUserToken(userId: string) {
    setBusyUserId(userId);
    setError(null);
    try {
      await requestFreshToken(userId);
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleGenerateAndCopyPrompt(userId: string) {
    setBusyUserId(userId);
    setError(null);
    try {
      const token = await requestFreshToken(userId);
      if (token) {
        copyPromptForUser(userId, token);
      }
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleUserDelete(userId: string) {
    setBusyUserId(userId);
    setError(null);
    try {
      const res = await hubFetch(`/api/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        users?: McpOsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error ?? t('settings.mcp.deleteUserError'));
        return;
      }
      applyMcpClientsPayload(data);
      if (selection?.kind === 'custom-user' && selection.userId === userId) {
        setSelection(null);
      }
      onChanged?.();
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleAddCustomUser() {
    if (creatingCustom) return;
    cleanupUnusedEphemeralCustomUser();
    setCreatingCustom(true);
    setError(null);
    try {
      const res = await hubFetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoName: true }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        user?: McpOsUser;
        token?: string;
        users?: McpOsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok || !data.user) {
        setError(data.error ?? t('settings.mcp.addError'));
        return;
      }
      if (Array.isArray(data.users)) {
        applyMcpClientsPayload({ users: data.users });
      } else {
        await refreshMcpClients();
      }

      let resolvedToken = typeof data.token === 'string' && data.token ? data.token : null;
      if (!resolvedToken) {
        resolvedToken = await requestFreshToken(data.user.id);
      } else {
        setRevealedToken({ userId: data.user.id, token: resolvedToken });
      }

      ephemeralCustomRef.current = { userId: data.user.id, copied: false };
      setSelection({ kind: 'custom-user', userId: data.user.id });
      onChanged?.();
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setCreatingCustom(false);
    }
  }

  const clientById = useMemo(() => new Map(hostClients.map((c) => [c.id, c])), [hostClients]);
  const builtinUserIds = useMemo(() => new Set(hostClients.map((c) => c.userId)), [hostClients]);

  const customRegisteredUsers = useMemo(
    () =>
      osUsers.filter(
        (u) =>
          u.role !== 'admin' &&
          !builtinUserIds.has(u.id) &&
          !isBuiltinClientId(u.id) &&
          (u.source !== 'mcp-host' || Boolean(u.lastSeenAt)),
      ),
    [osUsers, builtinUserIds],
  );

  const { registeredBuiltins, availableBuiltins } = useMemo(() => {
    const reg: HostMcpClientStatus[] = [];
    const avail: HostMcpClientStatus[] = [];
    for (const c of hostClients) {
      if (c.connected) reg.push(c);
      else avail.push(c);
    }
    reg.sort((a, b) => {
      const ua = osUserById.get(a.userId);
      const ub = osUserById.get(b.userId);
      return (ub?.actionCount ?? 0) - (ua?.actionCount ?? 0);
    });
    avail.sort((a, b) => {
      if (Boolean(a.needsUpgrade) !== Boolean(b.needsUpgrade)) return a.needsUpgrade ? -1 : 1;
      if (a.detected !== b.detected) return a.detected ? -1 : 1;
      return 0;
    });
    return { registeredBuiltins: reg, availableBuiltins: avail };
  }, [hostClients, osUserById]);

  function renderUserAccessCard(user: McpOsUser, allowDelete: boolean) {
    const busy = busyUserId === user.id;
    const revealed = revealedToken?.userId === user.id ? revealedToken.token : null;

    return (
      <div className="hi0-macset__group">
        <div className="hi0-macset__row">
          <span className="hi0-macset__row-title">{t('settings.mcp.enableAccessLabel')}</span>
          <Switch
            aria-label={t('settings.mcp.enableUserAria', { name: user.displayName })}
            checked={user.enabled}
            disabled={busy}
            onCheckedChange={(checked) => void handleUserUpdate(user, { enabled: checked })}
          />
        </div>

        <div className="hi0-macset__row">
          <span className="hi0-macset__row-title">{t('settings.mcp.workspacePath')}</span>
          <code className="hi0-macset__pkg-ver">/workspace/{user.homeDir}</code>
        </div>

        <div className="hi0-macset__row">
          <span className="hi0-macset__row-title">{t('settings.mcp.identityToken')}</span>
          <div className="hi0-macset__row-right">
            <code className="hi0-os-user-sec__token">{revealed ?? user.tokenPreview}</code>
            {revealed ? (
              <button
                type="button"
                className="hi0-os-perm-chip"
                data-on="true"
                onClick={() => {
                  void navigator.clipboard?.writeText(revealed).catch(() => null);
                  setCopiedTokenUser(user.id);
                  window.setTimeout(() => setCopiedTokenUser(null), 1500);
                }}
              >
                <Copy size={10} aria-hidden="true" />
                <span>
                  {copiedTokenUser === user.id ? t('common.copied') : t('common.copy')}
                </span>
              </button>
            ) : null}
            <button
              type="button"
              className="hi0-os-perm-chip"
              disabled={busy}
              onClick={() => void handleRotateUserToken(user.id)}
            >
              <RotateCw size={10} aria-hidden="true" />
              <span>{t('settings.mcp.rotateToken')}</span>
            </button>
          </div>
        </div>

        {allowDelete ? (
          <div className="hi0-macset__row" style={{ justifyContent: 'flex-end' }}>
            <Button
              size="sm"
              variant="danger"
              loading={busy}
              onClick={() => void handleUserDelete(user.id)}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{t('settings.mcp.deleteUserButton')}</span>
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  // ==================== Drill-Down: Custom Registered AI User Detail ====================
  if (selection?.kind === 'custom-user') {
    const user = osUserById.get(selection.userId);
    if (!user) {
      return (
        <div className="hi0-pref-stack">
          <div className="hi0-ai-detail-nav">
            <button
              type="button"
              className="hi0-macset__back-crumb"
              onClick={() => {
                cleanupUnusedEphemeralCustomUser();
                setSelection(null);
              }}
            >
              <ChevronLeft size={15} aria-hidden="true" />
              <span>{t('settings.mcp.backToList')}</span>
            </button>
          </div>
        </div>
      );
    }

    const activeCustomToken = revealedToken?.userId === user.id ? revealedToken.token : null;
    const isCustomConnected = Boolean(user.enabled && user.lastSeenAt);
    const isCustomAwaiting = Boolean(user.enabled && !user.lastSeenAt);
    const showConnectPrompt = !user.lastSeenAt;
    const activeCustomPrompt = showConnectPrompt
      ? buildCustomAgentConnectPrompt({
          token: activeCustomToken,
          includeToken: Boolean(activeCustomToken),
          locale,
        })
      : '';

    return (
      <div className="hi0-pref-stack">
        <div className="hi0-ai-detail-nav">
          <button
            type="button"
            className="hi0-macset__back-crumb"
            onClick={() => {
              cleanupUnusedEphemeralCustomUser();
              setSelection(null);
              setError(null);
            }}
          >
            <ChevronLeft size={15} aria-hidden="true" />
            <span>{t('settings.mcp.backToList')}</span>
          </button>
        </div>

        {error ? <Alert tone="danger" title={error} /> : null}

        <div className="hi0-macset__group">
          <div className="hi0-ai-detail-hero">
            <AgentOrb
              customName={user.autoNamePending ? 'AI' : user.displayName}
              customColor={user.color}
              size="lg"
              connected={isCustomConnected}
              awaiting={isCustomAwaiting}
              disabled={!user.enabled}
            />
            <div className="hi0-ai-detail-hero__text">
              <div className="hi0-ai-detail-hero__title">
                {user.autoNamePending ? t('drawer.connect.customTitle') : user.displayName}
              </div>
              <div className="hi0-ai-detail-hero__badges">
                <Badge size="sm" tone={isCustomConnected ? 'success' : 'neutral'}>
                  {!user.enabled
                    ? t('settings.mcp.statusDisabled')
                    : isCustomConnected
                      ? t('settings.mcp.status.connected')
                      : t('settings.mcp.status.awaitingHandshake')}
                </Badge>
              </div>
            </div>
          </div>
        </div>

        {showConnectPrompt ? (
          <div className="hi0-macset__group">
            <div className="hi0-mcp-prompt-box">
              <div className="hi0-mcp-prompt-box__head">
                <span className="hi0-mcp-prompt-box__label">{t('drawer.connect.customTitle')}</span>
                {activeCustomToken ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => copyPromptForUser(user.id, activeCustomToken)}
                  >
                    {copiedPromptUser === user.id ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Copy size={12} aria-hidden="true" />
                    )}
                    <span>
                      {copiedPromptUser === user.id
                        ? t('common.copied')
                        : t('drawer.connect.customCopyJson')}
                    </span>
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busyUserId === user.id}
                    onClick={() => void handleGenerateAndCopyPrompt(user.id)}
                  >
                    <RotateCw size={12} aria-hidden="true" />
                    <span>{t('drawer.connect.customRegenerate')}</span>
                  </Button>
                )}
              </div>
              <pre
                className="hi0-mcp-prompt-box__pre"
                onCopy={() => {
                  if (ephemeralCustomRef.current?.userId === user.id) {
                    ephemeralCustomRef.current.copied = true;
                  }
                }}
              >
                {activeCustomPrompt}
              </pre>
            </div>
          </div>
        ) : null}

        {renderUserAccessCard(user, true)}
      </div>
    );
  }

  // ==================== Drill-Down: Tier-1 Built-in Agent Detail ====================
  if (selection?.kind === 'builtin') {
    const client = clientById.get(selection.clientId);
    const meta = BUILTIN_AGENT_META[selection.clientId];
    const user = client ? osUserById.get(client.userId) : undefined;
    const busy = client ? busyClientId === client.id : false;
    const isConnected = Boolean(client?.connected);
    const isEnabled = !user || user.enabled;

    return (
      <div className="hi0-pref-stack">
        <div className="hi0-ai-detail-nav">
          <button
            type="button"
            className="hi0-macset__back-crumb"
            onClick={() => {
              setSelection(null);
              setError(null);
            }}
          >
            <ChevronLeft size={15} aria-hidden="true" />
            <span>{t('settings.mcp.backToList')}</span>
          </button>
          <Button
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void refreshMcpClients({ showLoading: true })}
          >
            <RefreshCw
              size={12}
              className={loading ? 'hi0-spin' : undefined}
              aria-hidden="true"
            />
            <span>{t('common.refresh')}</span>
          </Button>
        </div>

        {error ? <Alert tone="danger" title={error} /> : null}

        <div className="hi0-macset__group">
          <div className="hi0-ai-detail-hero">
            <AgentOrb
              clientId={selection.clientId}
              size="lg"
              connected={isConnected && isEnabled}
              disabled={isConnected && !isEnabled}
            />
            <div className="hi0-ai-detail-hero__text">
              <div className="hi0-ai-detail-hero__title">{client?.name ?? meta.name}</div>
              <div className="hi0-ai-detail-hero__badges">
                <Badge
                  size="sm"
                  tone={
                    isConnected && isEnabled
                      ? 'success'
                      : client?.needsUpgrade
                        ? 'warning'
                        : 'neutral'
                  }
                >
                  {isConnected
                    ? !isEnabled
                      ? t('settings.mcp.statusDisabled')
                      : t('settings.mcp.status.connected')
                    : client?.needsUpgrade
                      ? t('settings.mcp.status.needsUpgrade')
                      : client?.detected
                        ? t('settings.mcp.status.notConnected')
                        : t('settings.mcp.status.notInstalled')}
                </Badge>
              </div>
            </div>
            {client ? (
              <div className="hi0-ai-detail-hero__cta">
                {isConnected ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busy}
                    onClick={() => void handleHostClientToggle(client)}
                  >
                    <Unplug size={13} aria-hidden="true" />
                    <span>{t('settings.mcp.disconnectButton')}</span>
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busy}
                    onClick={() => void handleHostClientToggle(client)}
                  >
                    <PlugZap size={13} aria-hidden="true" />
                    <span>
                      {client.needsUpgrade
                        ? t('settings.mcp.updateConfigButton')
                        : t('settings.mcp.oneClickConnect')}
                    </span>
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {client ? (
          <div className="hi0-macset__group">
            {client.configPath ? (
              <div className="hi0-macset__row">
                <span className="hi0-macset__row-title">{t('settings.mcp.configPathLabel')}</span>
                <code className="hi0-macset__pkg-ver">{client.configPath}</code>
              </div>
            ) : null}

            <div className="hi0-macset__row">
              <span className="hi0-macset__row-title">{t('settings.mcp.testConnection')}</span>
              <div className="hi0-macset__row-right">
                {testResultByClient[client.id] ? (
                  <Badge
                    size="sm"
                    tone={testResultByClient[client.id].ok ? 'success' : 'danger'}
                  >
                    {testResultByClient[client.id].ok
                      ? testResultByClient[client.id].liveHandshake
                        ? t('settings.mcp.testPassedHandshake', {
                            ms: testResultByClient[client.id].latencyMs ?? 1,
                          })
                        : t('settings.mcp.testPassed', {
                            ms: testResultByClient[client.id].latencyMs ?? 1,
                          })
                      : testResultByClient[client.id].error || t('settings.mcp.testFailed')}
                  </Badge>
                ) : null}
                <Button
                  size="sm"
                  variant="secondary"
                  loading={testingClientId === client.id}
                  onClick={() => void handleTestClientConnection(client.id)}
                >
                  <span>
                    {testingClientId === client.id
                      ? t('settings.mcp.testing')
                      : t('settings.mcp.testConnection')}
                  </span>
                </Button>
              </div>
            </div>

            {client.manualCommand ? (
              <div className="hi0-macset__row">
                <span className="hi0-macset__row-title">{t('settings.mcp.manualConfigLabel')}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(client.manualCommand).catch(() => null);
                    setCopiedManualClient(client.id);
                    window.setTimeout(
                      () => setCopiedManualClient((prev) => (prev === client.id ? null : prev)),
                      1600,
                    );
                  }}
                >
                  {copiedManualClient === client.id ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Copy size={12} aria-hidden="true" />
                  )}
                  <span>
                    {copiedManualClient === client.id
                      ? t('common.copied')
                      : t('settings.mcp.copyManualConfig')}
                  </span>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {isConnected && user ? renderUserAccessCard(user, false) : null}
      </div>
    );
  }

  // ==================== Main GUI Grid (5 Tier-1 Clients + Other Clients / Standard Config) ====================
  const hasRegistered = registeredBuiltins.length > 0 || customRegisteredUsers.length > 0;

  return (
    <div className="hi0-pref-stack">
      {error ? <Alert tone="danger" title={error} /> : null}

      {hasRegistered ? (
        <div>
          <div className="hi0-macset__section-head">
            <span className="hi0-macset__section-label">{t('settings.mcp.registeredSection')}</span>
            <Button
              size="sm"
              variant="ghost"
              loading={loading}
              onClick={() => void refreshMcpClients({ showLoading: true })}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>{t('common.refresh')}</span>
            </Button>
          </div>
          <div className="hi0-macset__group">
            <div className="hi0-ai-grid">
              {registeredBuiltins.map((client) => {
                const user = osUserById.get(client.userId);
                const isEnabled = !user || user.enabled;
                const subText =
                  user && !user.enabled
                    ? t('settings.mcp.statusDisabled')
                    : t('settings.mcp.status.connected');
                return (
                  <button
                    key={client.id}
                    type="button"
                    className="hi0-ai-tile"
                    data-connected={isEnabled}
                    onClick={() => setSelection({ kind: 'builtin', clientId: client.id })}
                  >
                    <AgentOrb
                      clientId={client.id}
                      connected={isEnabled}
                      disabled={!isEnabled}
                    />
                    <span className="hi0-ai-tile__name">{client.name}</span>
                    <span className="hi0-ai-tile__meta" data-live={isEnabled}>
                      {subText}
                    </span>
                  </button>
                );
              })}

              {customRegisteredUsers.map((user) => {
                const isEnabled = Boolean(user.enabled);
                const isConnected = isEnabled && Boolean(user.lastSeenAt);
                const isAwaiting = isEnabled && !user.lastSeenAt;
                return (
                  <button
                    key={user.id}
                    type="button"
                    className="hi0-ai-tile"
                    data-connected={isConnected}
                    onClick={() => setSelection({ kind: 'custom-user', userId: user.id })}
                  >
                    <AgentOrb
                      customName={user.displayName}
                      customColor={user.color}
                      connected={isConnected}
                      awaiting={isAwaiting}
                      disabled={!user.enabled}
                    />
                    <span className="hi0-ai-tile__name">{user.displayName}</span>
                    <span className="hi0-ai-tile__meta" data-live={isConnected}>
                      {!user.enabled
                        ? t('settings.mcp.statusDisabled')
                        : isConnected
                          ? t('settings.mcp.status.connected')
                          : t('settings.mcp.status.awaitingHandshake')}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {availableBuiltins.length > 0 || !hasRegistered ? (
        <div>
          <div className="hi0-macset__section-head">
            <span className="hi0-macset__section-label">{t('settings.mcp.detectedSection')}</span>
            {!hasRegistered ? (
              <Button
                size="sm"
                variant="ghost"
                loading={loading}
                onClick={() => void refreshMcpClients({ showLoading: true })}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>{t('common.refresh')}</span>
              </Button>
            ) : null}
          </div>
          <div className="hi0-macset__group">
            <div className="hi0-ai-grid">
              {availableBuiltins.map((client) => (
                <button
                  key={client.id}
                  type="button"
                  className={client.detected ? 'hi0-ai-tile' : 'hi0-ai-tile hi0-ai-tile--muted'}
                  onClick={() => setSelection({ kind: 'builtin', clientId: client.id })}
                >
                  <AgentOrb clientId={client.id} />
                  <span className="hi0-ai-tile__name">{client.name}</span>
                  <span
                    className="hi0-ai-tile__meta"
                    data-warn={client.needsUpgrade ? 'true' : undefined}
                  >
                    {client.needsUpgrade
                      ? t('settings.mcp.status.needsUpgrade')
                      : client.detected
                        ? t('settings.mcp.status.notConnected')
                        : t('settings.mcp.status.notInstalled')}
                  </span>
                </button>
              ))}

              <button
                type="button"
                className="hi0-ai-tile hi0-ai-tile--custom"
                disabled={creatingCustom}
                onClick={() => void handleAddCustomUser()}
              >
                <span className="hi0-ai-orb hi0-ai-orb--md hi0-ai-orb--add" aria-hidden="true">
                  <Plus size={22} strokeWidth={1.9} />
                </span>
                <span className="hi0-ai-tile__name">{t('settings.mcp.customAddLabel')}</span>
                <span className="hi0-ai-tile__meta">&nbsp;</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
