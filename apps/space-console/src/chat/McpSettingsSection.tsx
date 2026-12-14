import {
  Check,
  ChevronDown,
  ChevronLeft,
  Copy,
  Layers,
  LoaderCircle,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCw,
  Trash2,
  Unplug,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n';
import { Alert, Badge, Button, Switch } from '../ui';
import {
  BUILTIN_AGENT_META,
  isBuiltinClientId,
  type BuiltinClientId,
  type HostMcpClientStatus,
} from '../onboarding/ai-agents';
import {
  buildCustomAgentConnectPrompt,
  pickDefaultCustomAgentName,
} from '../onboarding/custom-agent-prompt';
import './mcp-flow.css';

export interface McpSettingsSectionProps {
  settingsOpen: boolean;
  onChanged?: () => void;
}

interface InspectedExternalSkill {
  id: string;
  name: string;
  description: string;
  kind: 'skill' | 'rule' | 'command';
  origin: 'user' | 'shared' | 'plugin' | 'builtin';
  hi0Related: boolean;
  displayPath: string;
}

interface InspectedMcpServerSummary {
  name: string;
  transport: 'http' | 'stdio' | 'unknown';
  isHi0: boolean;
}

interface HostAgentInspectionReport {
  clientId: BuiltinClientId;
  scannedAt: number;
  skills: InspectedExternalSkill[];
  mcpServers: InspectedMcpServerSummary[];
  counts: {
    totalSkills: number;
    hi0Related: number;
    builtinOrPlugin: number;
    userOrShared: number;
    mcpServers: number;
  };
  limitations: string;
}

interface OsUserPermissions {
  desktopControl: boolean;
  shellExec: boolean;
  globalReadWrite: boolean;
  installApps: boolean;
  systemAdmin: boolean;
}

type OsUserTrustLevel = 'collaborator' | 'sandbox' | 'readonly';

interface OsUser {
  id: string;
  displayName: string;
  role: 'admin' | 'agent';
  source: 'builtin' | 'mcp-host' | 'manual';
  enabled: boolean;
  color: string;
  trustLevel: OsUserTrustLevel;
  homeDir: string;
  permissions: OsUserPermissions;
  credentialScopes: string[];
  tokenPreview: string;
  createdAt: number;
  lastSeenAt: number | null;
  actionCount: number;
}

type DetailSelection =
  | { kind: 'builtin'; clientId: BuiltinClientId }
  | { kind: 'custom-user'; userId: string }
  | { kind: 'new-custom' }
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
  const fullBleed = clientId === 'eve';

  return (
    <span
      className={`hi0-ai-orb hi0-ai-orb--${size} ${avClass}${fullBleed ? ' hi0-ai-orb--fullbleed' : ''}`}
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
  const [hostClients, setHostClients] = useState<HostMcpClientStatus[]>([]);
  const [osUsers, setOsUsers] = useState<OsUser[]>([]);
  const [loading, setLoading] = useState(false);
  const [showMoreClients, setShowMoreClients] = useState(false);
  const [selection, setSelection] = useState<DetailSelection>(null);

  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [inspectReports, setInspectReports] = useState<
    Partial<Record<BuiltinClientId, HostAgentInspectionReport>>
  >({});
  const [inspectLoadingId, setInspectLoadingId] = useState<BuiltinClientId | null>(null);
  const [inspectTab, setInspectTab] = useState<'all' | 'mcp'>('all');

  const [revealedToken, setRevealedToken] = useState<{ userId: string; token: string } | null>(
    null,
  );
  const [copiedTokenUser, setCopiedTokenUser] = useState<string | null>(null);
  const [copiedPromptUser, setCopiedPromptUser] = useState<string | null>(null);

  const [customDraftName, setCustomDraftName] = useState('');
  const [creatingCustom, setCreatingCustom] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadHostClientsAndUsers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/mcp/clients');
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        clients?: HostMcpClientStatus[];
        users?: OsUser[];
      };
      if (data.ok) {
        if (Array.isArray(data.clients)) setHostClients(data.clients);
        if (Array.isArray(data.users)) setOsUsers(data.users);
      }
    } catch {
      // Ignore while booting
    } finally {
      setLoading(false);
    }
  }, []);

  const inspectHostClient = useCallback(async (clientId: BuiltinClientId) => {
    setInspectLoadingId(clientId);
    try {
      const res = await fetch(`/api/mcp/clients/${encodeURIComponent(clientId)}/inspect`);
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        report?: HostAgentInspectionReport;
      };
      if (res.ok && data.ok && data.report) {
        setInspectReports((prev) => ({ ...prev, [clientId]: data.report! }));
      }
    } catch {
      // Ignore transient errors
    } finally {
      setInspectLoadingId((prev) => (prev === clientId ? null : prev));
    }
  }, []);

  useEffect(() => {
    if (!settingsOpen) {
      setSelection(null);
      setError(null);
      setRevealedToken(null);
      setCustomDraftName('');
      return;
    }
    setError(null);
    void loadHostClientsAndUsers();
  }, [settingsOpen, loadHostClientsAndUsers]);

  useEffect(() => {
    if (selection?.kind === 'builtin') {
      setInspectTab('all');
      void inspectHostClient(selection.clientId);
    }
  }, [selection, inspectHostClient]);

  async function handleHostClientToggle(client: HostMcpClientStatus) {
    setBusyClientId(client.id);
    setError(null);
    try {
      const res = client.connected
        ? await fetch(`/api/mcp/clients/${encodeURIComponent(client.id)}`, { method: 'DELETE' })
        : await fetch(`/api/mcp/clients/${encodeURIComponent(client.id)}/install`, {
            method: 'POST',
          });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        clients?: HostMcpClientStatus[];
        users?: OsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(
          data.error ??
            (client.connected ? t('settings.mcp.disconnectError') : t('settings.mcp.connectError')),
        );
        return;
      }
      if (Array.isArray(data.clients)) setHostClients(data.clients);
      if (Array.isArray(data.users)) setOsUsers(data.users);
      if (isBuiltinClientId(client.id)) {
        void inspectHostClient(client.id);
      }
      onChanged?.();
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setBusyClientId(null);
    }
  }

  async function handleUserUpdate(
    user: OsUser,
    patch: {
      enabled?: boolean;
      trustLevel?: OsUserTrustLevel;
      credentialScopes?: string[];
      permissions?: Partial<OsUserPermissions>;
    },
  ) {
    setBusyUserId(user.id);
    setError(null);
    try {
      const res = await fetch(`/api/users/${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        users?: OsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error ?? t('settings.mcp.updatePermissionsError'));
        return;
      }
      if (Array.isArray(data.users)) setOsUsers(data.users);
      onChanged?.();
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setBusyUserId(null);
    }
  }

  async function requestFreshToken(userId: string): Promise<string | null> {
    const res = await fetch(`/api/users/${encodeURIComponent(userId)}/rotate-token`, {
      method: 'POST',
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as {
      ok?: boolean;
      token?: string;
      users?: OsUser[];
      error?: string;
    };
    if (!res.ok || !data.ok || !data.token) {
      setError(data.error ?? t('settings.mcp.rotateTokenError'));
      return null;
    }
    if (Array.isArray(data.users)) setOsUsers(data.users);
    setRevealedToken({ userId, token: data.token });
    return data.token;
  }

  function copyPromptForToken(userId: string, token: string): string {
    const prompt = buildCustomAgentConnectPrompt({ token, locale });
    void navigator.clipboard?.writeText(prompt).catch(() => null);
    setCopiedPromptUser(userId);
    window.setTimeout(() => setCopiedPromptUser((prev) => (prev === userId ? null : prev)), 1800);
    return prompt;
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
        copyPromptForToken(userId, token);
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
      const res = await fetch(`/api/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        users?: OsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error ?? t('settings.mcp.deleteUserError'));
        return;
      }
      if (Array.isArray(data.users)) setOsUsers(data.users);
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

  async function handleCreateCustomUser(ev: FormEvent) {
    ev.preventDefault();
    if (creatingCustom) return;
    const displayName =
      customDraftName.trim() ||
      pickDefaultCustomAgentName(customRegisteredUsers.map((u) => u.displayName));
    setCreatingCustom(true);
    setError(null);
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        user?: OsUser;
        token?: string;
        users?: OsUser[];
        error?: string;
      };
      if (!res.ok || !data.ok || !data.user) {
        setError(data.error ?? t('settings.mcp.addError'));
        return;
      }
      if (Array.isArray(data.users)) setOsUsers(data.users);
      else await loadHostClientsAndUsers();

      let resolvedToken = typeof data.token === 'string' && data.token ? data.token : null;
      if (!resolvedToken) {
        resolvedToken = await requestFreshToken(data.user.id);
      } else {
        setRevealedToken({ userId: data.user.id, token: resolvedToken });
      }
      if (resolvedToken) {
        copyPromptForToken(data.user.id, resolvedToken);
      }

      setCustomDraftName('');
      setSelection({ kind: 'custom-user', userId: data.user.id });
      onChanged?.();
    } catch {
      setError(t('settings.mcp.serviceUnavailable'));
    } finally {
      setCreatingCustom(false);
    }
  }

  const osUserById = useMemo(() => new Map(osUsers.map((u) => [u.id, u])), [osUsers]);
  const clientById = useMemo(() => new Map(hostClients.map((c) => [c.id, c])), [hostClients]);
  const builtinUserIds = useMemo(() => new Set(hostClients.map((c) => c.userId)), [hostClients]);

  const customRegisteredUsers = useMemo(
    () =>
      osUsers.filter(
        (u) =>
          u.role !== 'admin' &&
          !builtinUserIds.has(u.id) &&
          (hostClients.length > 0 || !isBuiltinClientId(u.id)) &&
          (u.source !== 'mcp-host' || Boolean(u.lastSeenAt)),
      ),
    [osUsers, builtinUserIds, hostClients.length],
  );

  // Live poll while viewing an awaiting custom Agent so handshake flips status automatically
  const awaitingSelectedCustomUser = Boolean(
    settingsOpen &&
      selection?.kind === 'custom-user' &&
      osUserById.get(selection.userId)?.enabled &&
      !osUserById.get(selection.userId)?.lastSeenAt,
  );

  useEffect(() => {
    if (!awaitingSelectedCustomUser) return;
    const timer = window.setInterval(() => {
      void loadHostClientsAndUsers();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [awaitingSelectedCustomUser, loadHostClientsAndUsers]);

  // Partition built-in clients cleanly: any connected client (MCP config written) appears in Connected.
  const { registeredBuiltins, detectedUnconnected, undetectedBuiltins } = useMemo(() => {
    const reg: HostMcpClientStatus[] = [];
    const det: HostMcpClientStatus[] = [];
    const other: HostMcpClientStatus[] = [];
    for (const c of hostClients) {
      if (c.connected) {
        reg.push(c);
      } else if (c.detected) {
        det.push(c);
      } else {
        other.push(c);
      }
    }
    reg.sort((a, b) => {
      const ua = osUserById.get(a.userId);
      const ub = osUserById.get(b.userId);
      return (ub?.actionCount ?? 0) - (ua?.actionCount ?? 0);
    });
    return { registeredBuiltins: reg, detectedUnconnected: det, undetectedBuiltins: other };
  }, [hostClients, osUserById]);

  function renderUserAccessCard(user: OsUser, allowDelete: boolean) {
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

  // ==================== Drill-Down: Create Custom AI User ====================
  if (selection?.kind === 'new-custom') {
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
        </div>

        {error ? <Alert tone="danger" title={error} /> : null}

        <form className="hi0-macset__group" onSubmit={(ev) => void handleCreateCustomUser(ev)}>
          <div className="hi0-ai-detail-hero">
            <AgentOrb customName={customDraftName || 'AI'} size="lg" />
            <div className="hi0-ai-detail-hero__text">
              <div className="hi0-ai-detail-hero__title">{t('settings.mcp.customTitle')}</div>
              <span className="hi0-macset__row-sub">
                /workspace/users/
                {customDraftName
                  .trim()
                  .toLowerCase()
                  .replace(/[^a-z0-9-]+/g, '-') || 'custom-agent'}
              </span>
            </div>
          </div>

          <div className="hi0-macset__row">
            <span className="hi0-macset__row-title">{t('settings.mcp.fieldName')}</span>
            <input
              type="text"
              className="hi0-macset__inline-input hi0-macset__inline-input--sm"
              aria-label={t('settings.mcp.fieldName')}
              placeholder={t('settings.mcp.customNamePlaceholder')}
              value={customDraftName}
              disabled={creatingCustom}
              autoFocus
              onChange={(ev) => setCustomDraftName(ev.target.value)}
            />
          </div>

          <div className="hi0-macset__row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={creatingCustom}
              onClick={() => {
                setSelection(null);
                setError(null);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              loading={creatingCustom}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('drawer.connect.customCreate')}</span>
            </Button>
          </div>
        </form>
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
              onClick={() => setSelection(null)}
            >
              <ChevronLeft size={15} aria-hidden="true" />
              <span>{t('settings.mcp.backToList')}</span>
            </button>
          </div>
        </div>
      );
    }

    const activeCustomToken = revealedToken?.userId === user.id ? revealedToken.token : null;
    const activeCustomPrompt = activeCustomToken
      ? buildCustomAgentConnectPrompt({ token: activeCustomToken, locale })
      : null;
    const isCustomConnected = Boolean(user.enabled && user.lastSeenAt);
    const isCustomAwaiting = Boolean(user.enabled && !user.lastSeenAt);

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
        </div>

        {error ? <Alert tone="danger" title={error} /> : null}

        <div className="hi0-macset__group">
          <div className="hi0-ai-detail-hero">
            <AgentOrb
              clientId={isBuiltinClientId(user.id) ? user.id : undefined}
              customName={user.displayName}
              customColor={user.color}
              size="lg"
              connected={isCustomConnected}
              awaiting={isCustomAwaiting}
              disabled={!user.enabled}
            />
            <div className="hi0-ai-detail-hero__text">
              <div className="hi0-ai-detail-hero__title">{user.displayName}</div>
              <div className="hi0-ai-detail-hero__badges">
                <Badge size="sm" tone={isCustomConnected ? 'success' : 'neutral'}>
                  {!user.enabled
                    ? t('settings.mcp.statusDisabled')
                    : isCustomConnected
                      ? t('settings.mcp.status.connected')
                      : t('settings.mcp.status.awaitingHandshake')}
                </Badge>
                {user.actionCount > 0 ? (
                  <Badge size="sm" tone="neutral">
                    {t('settings.mcp.actionCount', { count: user.actionCount })}
                  </Badge>
                ) : null}
              </div>
            </div>
          </div>
        </div>

        <div className="hi0-macset__group">
          {activeCustomPrompt && activeCustomToken ? (
            <div className="hi0-mcp-prompt-box">
              <div className="hi0-mcp-prompt-box__head">
                <span className="hi0-mcp-prompt-box__label">
                  {t('drawer.connect.customTitle')}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => copyPromptForToken(user.id, activeCustomToken)}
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
              </div>
              <pre className="hi0-mcp-prompt-box__pre">{activeCustomPrompt}</pre>
            </div>
          ) : (
            <div className="hi0-macset__row">
              <span className="hi0-macset__row-title">{t('drawer.connect.customTitle')}</span>
              <Button
                size="sm"
                variant="primary"
                loading={busyUserId === user.id}
                onClick={() => void handleGenerateAndCopyPrompt(user.id)}
              >
                <Copy size={12} aria-hidden="true" />
                <span>{t('drawer.connect.customRegenerate')}</span>
              </Button>
            </div>
          )}
        </div>

        {renderUserAccessCard(user, true)}
      </div>
    );
  }

  // ==================== Drill-Down: Built-in Agent Detail ====================
  if (selection?.kind === 'builtin') {
    const client = clientById.get(selection.clientId);
    const meta = BUILTIN_AGENT_META[selection.clientId];
    const user = client ? osUserById.get(client.userId) : undefined;
    const busy = client ? busyClientId === client.id : false;
    const isConnected = Boolean(client?.connected);
    const isEnabled = !user || user.enabled;
    const report = inspectReports[selection.clientId];
    const inspecting = inspectLoadingId === selection.clientId;
    const filteredSkills = report ? report.skills : [];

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
            disabled={inspecting}
            onClick={() => {
              void loadHostClientsAndUsers();
              void inspectHostClient(selection.clientId);
            }}
          >
            <RefreshCw
              size={12}
              className={inspecting ? 'hi0-spin' : undefined}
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
                <Badge size="sm" tone={isConnected && isEnabled ? 'success' : 'neutral'}>
                  {isConnected
                    ? !isEnabled
                      ? t('settings.mcp.statusDisabled')
                      : t('settings.mcp.status.connected')
                    : client?.detected
                      ? t('settings.mcp.status.notConnected')
                      : t('settings.mcp.status.notInstalled')}
                </Badge>
                {isConnected && client ? (
                  <Badge size="sm" tone="neutral">
                    {client.transport.toUpperCase()}
                  </Badge>
                ) : null}
                {isConnected && user && user.actionCount > 0 ? (
                  <Badge size="sm" tone="neutral">
                    {t('settings.mcp.actionCount', { count: user.actionCount })}
                  </Badge>
                ) : null}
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
                    <span>{t('settings.mcp.oneClickConnect')}</span>
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {isConnected && user ? renderUserAccessCard(user, false) : null}

        {/* Installed Skills & MCP Services (no "Hi0 Related" tab, no sparkle icon) */}
        <div>
          <div className="hi0-macset__section-label">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <Layers size={12} aria-hidden="true" />
              <span>{t('settings.mcp.skillsSectionTitle')}</span>
            </span>
          </div>
          <div className="hi0-macset__group">
            <div className="hi0-ai-skills-bar">
              <div
                className="hi0-ai-pill-tabs"
                role="tablist"
                aria-label={t('settings.mcp.skillsFilterAria')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectTab === 'all'}
                  className="hi0-ai-pill-tab"
                  data-active={inspectTab === 'all'}
                  onClick={() => setInspectTab('all')}
                >
                  {t('settings.mcp.tabAllSkills')}{' '}
                  {report ? `(${report.counts.totalSkills})` : ''}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectTab === 'mcp'}
                  className="hi0-ai-pill-tab"
                  data-active={inspectTab === 'mcp'}
                  onClick={() => setInspectTab('mcp')}
                >
                  {t('settings.mcp.tabMcpServers')}{' '}
                  {report ? `(${report.counts.mcpServers})` : ''}
                </button>
              </div>
            </div>

            {inspecting && !report ? (
              <div className="hi0-macset__empty">
                <LoaderCircle
                  size={15}
                  className="hi0-spin"
                  style={{ display: 'inline-block', verticalAlign: 'middle', marginRight: 6 }}
                  aria-hidden="true"
                />
                {t('settings.mcp.scanningHost')}
              </div>
            ) : inspectTab === 'mcp' ? (
              report && report.mcpServers.length > 0 ? (
                <div className="hi0-ai-skills-list">
                  {report.mcpServers.map((srv) => (
                    <div key={srv.name} className="hi0-macset__row">
                      <span className="hi0-macset__row-title hi0-macset__mono">{srv.name}</span>
                      <Badge size="sm" tone={srv.isHi0 ? 'info' : 'neutral'}>
                        {srv.isHi0 ? 'Hi0' : srv.transport.toUpperCase()}
                      </Badge>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="hi0-macset__empty">{t('settings.mcp.noMcpDetected')}</div>
              )
            ) : filteredSkills.length > 0 ? (
              <div className="hi0-ai-skills-list">
                {filteredSkills.map((skill) => (
                  <div key={skill.id} className="hi0-ai-skill-row">
                    <div className="hi0-ai-skill-row__top">
                      <span className="hi0-macset__row-title">{skill.name}</span>
                      {skill.hi0Related ? (
                        <Badge size="sm" tone="info">
                          {t('settings.mcp.hi0RelatedBadge')}
                        </Badge>
                      ) : null}
                      <Badge size="sm" tone="neutral">
                        {skill.origin === 'builtin'
                          ? t('settings.mcp.originBuiltin')
                          : skill.origin === 'plugin'
                            ? t('settings.mcp.originPlugin')
                            : skill.origin === 'shared'
                              ? t('settings.mcp.originShared')
                              : skill.kind === 'rule'
                                ? 'Rule'
                                : skill.kind === 'command'
                                  ? 'Command'
                                  : t('settings.mcp.originUser')}
                      </Badge>
                    </div>
                    {skill.description ? (
                      <div className="hi0-ai-skill-row__desc">{skill.description}</div>
                    ) : null}
                    <code className="hi0-ai-skill-row__path">{skill.displayPath}</code>
                  </div>
                ))}
              </div>
            ) : (
              <div className="hi0-macset__empty">
                {t('settings.mcp.noLocalSkills')}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ==================== Main GUI Grid (Registered First -> Detected -> Custom -> More) ====================
  const hasRegistered = registeredBuiltins.length > 0 || customRegisteredUsers.length > 0;

  return (
    <div className="hi0-pref-stack">
      {error ? <Alert tone="danger" title={error} /> : null}

      {/* Section 1: Registered & Connected AI Users (Front & Center) */}
      {hasRegistered ? (
        <div>
          <div className="hi0-macset__section-head">
            <span className="hi0-macset__section-label">{t('settings.mcp.registeredSection')}</span>
            <Button
              size="sm"
              variant="ghost"
              loading={loading}
              onClick={() => void loadHostClientsAndUsers()}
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
                      clientId={isBuiltinClientId(user.id) ? user.id : undefined}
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

              {detectedUnconnected.length === 0 ? (
                <button
                  type="button"
                  className="hi0-ai-tile hi0-ai-tile--custom"
                  onClick={() => {
                    setError(null);
                    setSelection({ kind: 'new-custom' });
                  }}
                >
                  <span className="hi0-ai-orb hi0-ai-orb--md hi0-ai-orb--add" aria-hidden="true">
                    <Plus size={22} strokeWidth={1.9} />
                  </span>
                  <span className="hi0-ai-tile__name">{t('settings.mcp.customAddLabel')}</span>
                  <span className="hi0-ai-tile__meta">&nbsp;</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* Section 2: Auto-Detected Installed Clients + Custom Add */}
      {detectedUnconnected.length > 0 || !hasRegistered ? (
        <div>
          <div className="hi0-macset__section-head">
            <span className="hi0-macset__section-label">{t('settings.mcp.detectedSection')}</span>
            {!hasRegistered ? (
              <Button
                size="sm"
                variant="ghost"
                loading={loading}
                onClick={() => void loadHostClientsAndUsers()}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>{t('common.refresh')}</span>
              </Button>
            ) : null}
          </div>
          <div className="hi0-macset__group">
            <div className="hi0-ai-grid">
              {detectedUnconnected.map((client) => (
                <button
                  key={client.id}
                  type="button"
                  className="hi0-ai-tile"
                  onClick={() => setSelection({ kind: 'builtin', clientId: client.id })}
                >
                  <AgentOrb clientId={client.id} />
                  <span className="hi0-ai-tile__name">{client.name}</span>
                  <span className="hi0-ai-tile__meta">{t('settings.mcp.status.notConnected')}</span>
                </button>
              ))}

              <button
                type="button"
                className="hi0-ai-tile hi0-ai-tile--custom"
                onClick={() => {
                  setError(null);
                  setSelection({ kind: 'new-custom' });
                }}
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

      {/* Section 3: Collapsible More Supported Clients */}
      {undetectedBuiltins.length > 0 ? (
        <div>
          <div className="hi0-macset__section-head">
            <span className="hi0-macset__section-label">
              {t('settings.mcp.otherSupportedSection')}
            </span>
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={showMoreClients}
              onClick={() => setShowMoreClients((v) => !v)}
            >
              <span>
                {showMoreClients
                  ? t('settings.mcp.hideUninstalled')
                  : t('settings.mcp.moreSupported', { count: undetectedBuiltins.length })}
              </span>
              <ChevronDown
                size={12}
                aria-hidden="true"
                className="hi0-inspect-chevron"
                data-open={showMoreClients}
              />
            </Button>
          </div>
          {showMoreClients ? (
            <div className="hi0-macset__group">
              <div className="hi0-ai-grid">
                {undetectedBuiltins.map((client) => (
                  <button
                    key={client.id}
                    type="button"
                    className="hi0-ai-tile hi0-ai-tile--muted"
                    onClick={() => setSelection({ kind: 'builtin', clientId: client.id })}
                  >
                    <AgentOrb clientId={client.id} />
                    <span className="hi0-ai-tile__name">{client.name}</span>
                    <span className="hi0-ai-tile__meta">
                      {t('settings.mcp.status.notInstalled')}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
