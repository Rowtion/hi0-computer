import { Check, ChevronDown, ChevronRight, Code2, Copy, FileJson, Link2, LoaderCircle, Lock, PlugZap } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { resolveBuiltinClientState } from '../onboarding/ai-agents';
import {
  applyMcpClientsPayload,
  cachePendingCustomToken,
  getPendingCustomToken,
  useMcpClientsLease,
  type McpOsUser,
  type McpOsUserPermissions,
} from '../stores/mcp-clients-store';
import { Badge, Button, DisclosureButton, DropdownMenu, SegmentedControl, Switch, useLiveAnnouncer } from '../ui';
import { buildAuthenticatedMcpSnippet, type SettingsMcpSnippetFormat } from './mcp-snippet';

export interface ExternalAgentAccessRowProps {
  active: boolean;
  onChanged?: () => void;
  onOpenConnectApps?: () => void;
}

interface ExternalAgentAccessResponse {
  ok?: boolean;
  enabled?: boolean;
  endpoint?: string;
  error?: string;
}

interface UserTokenResponse {
  ok?: boolean;
  user?: { id: string; lastSeenAt?: number | null };
  token?: string;
  users?: McpOsUser[];
  error?: string;
}

interface UserPermissionsResponse {
  ok?: boolean;
  user?: McpOsUser;
  users?: McpOsUser[];
  error?: string;
}

type ClientTrustLevel = 'collaborator' | 'readonly';

interface EffectiveClientPermissions extends McpOsUserPermissions {
  trustLevel: ClientTrustLevel;
  systemAdmin: false;
}

interface McpClientPermissionRow {
  id: string;
  displayName: string;
  status: 'connected' | 'awaiting_handshake';
  user: McpOsUser;
}

const DEFAULT_LOCAL_MCP_ENDPOINT = 'http://127.0.0.1:1108/mcp';
const SETTINGS_MCP_USER_ID = 'settings-mcp';
const SETTINGS_MCP_DISPLAY_NAME = 'Manual MCP Client';

function resolveUserPermissions(user: McpOsUser): EffectiveClientPermissions {
  const isReadonly =
    user.readonly === true ||
    user.trustLevel === 'readonly' ||
    (user.permissions !== undefined &&
      user.permissions.desktopControl === false &&
      user.permissions.shellExec === false);
  if (isReadonly) {
    return {
      trustLevel: 'readonly',
      desktopControl: false,
      shellExec: false,
      systemAdmin: false,
    };
  }
  return {
    trustLevel: 'collaborator',
    desktopControl: user.permissions?.desktopControl !== false,
    shellExec: user.permissions?.shellExec !== false,
    systemAdmin: false,
  };
}

export function ExternalAgentAccessRow({
  active,
  onChanged,
  onOpenConnectApps,
}: ExternalAgentAccessRowProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [enabled, setEnabled] = useState(true);
  const [endpoint, setEndpoint] = useState(DEFAULT_LOCAL_MCP_ENDPOINT);
  const [saving, setSaving] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const { copied, copy } = useCopyFeedback(1600);
  const [error, setError] = useState<FormattedUserError | null>(null);
  const [clientsExpanded, setClientsExpanded] = useState(true);
  const [optimisticPerms, setOptimisticPerms] = useState<Record<string, EffectiveClientPermissions>>({});
  const [savingClients, setSavingClients] = useState<Record<string, boolean>>({});
  const [clientErrors, setClientErrors] = useState<Record<string, FormattedUserError>>({});
  const pendingUserIdRef = useRef<string | null>(null);
  const mcpStore = useMcpClientsLease(active && enabled);
  const clientRows = useMemo<McpClientPermissionRow[]>(() => {
    const userById = new Map<string, McpOsUser>();
    for (const u of mcpStore.users) {
      userById.set(u.id, u);
    }
    const seen = new Set<string>();
    const rows: McpClientPermissionRow[] = [];

    for (const c of mcpStore.clients) {
      const state = resolveBuiltinClientState(c);
      if (state === 'not_connected') continue;
      const userId = c.userId || c.id;
      const user = userById.get(userId);
      if (!user || !user.enabled || user.role === 'admin' || seen.has(user.id)) continue;
      seen.add(user.id);
      rows.push({
        id: user.id,
        displayName: user.displayName || c.name,
        status: state,
        user,
      });
    }

    for (const cu of mcpStore.customUsers) {
      const user = userById.get(cu.id);
      if (!user || !user.enabled || user.role === 'admin' || seen.has(user.id)) continue;
      seen.add(user.id);
      rows.push({
        id: user.id,
        displayName: user.displayName || cu.displayName,
        status: cu.connected ? 'connected' : 'awaiting_handshake',
        user,
      });
    }

    return rows;
  }, [mcpStore.clients, mcpStore.customUsers, mcpStore.users]);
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
      setClientErrors({});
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

  const provisionOrReuseToken = async (): Promise<string> => {
    // 1. Reuse an in-memory pending token for our current unconnected slot if still valid.
    const cachedId = pendingUserIdRef.current;
    if (cachedId) {
      const cachedUser = mcpStore.users.find((u) => u.id === cachedId);
      const cachedToken = getPendingCustomToken(cachedId);
      if (cachedToken && (!cachedUser || (cachedUser.enabled && !cachedUser.lastSeenAt))) {
        return cachedToken;
      }
    }

    // 2. Check the dedicated Settings manual-client user if it exists and has not connected yet.
    const existingSettingsUser = mcpStore.users.find((u) => u.id === SETTINGS_MCP_USER_ID);
    if (existingSettingsUser && existingSettingsUser.enabled && !existingSettingsUser.lastSeenAt) {
      const existingCached = getPendingCustomToken(existingSettingsUser.id);
      if (existingCached) {
        pendingUserIdRef.current = existingSettingsUser.id;
        return existingCached;
      }
      const rotateRes = await hubFetch(
        `/api/users/${encodeURIComponent(existingSettingsUser.id)}/rotate-token`,
        { method: 'POST' },
      );
      const rotateData = (await rotateRes.json().catch(() => null)) as UserTokenResponse | null;
      if (!rotateRes.ok || !rotateData?.ok || !rotateData.token) {
        throw new Error(rotateData?.error || `HTTP ${rotateRes.status}`);
      }
      cachePendingCustomToken(existingSettingsUser.id, rotateData.token);
      pendingUserIdRef.current = existingSettingsUser.id;
      if (Array.isArray(rotateData.users)) {
        applyMcpClientsPayload({ users: rotateData.users });
      }
      onChanged?.();
      return rotateData.token;
    }

    // 3. Create the dedicated Settings user if it doesn't exist yet; otherwise provision a fresh
    // per-client autoName slot so we never invalidate an already-connected client's token.
    const createBody = existingSettingsUser
      ? { autoName: true }
      : { id: SETTINGS_MCP_USER_ID, displayName: SETTINGS_MCP_DISPLAY_NAME };
    const createRes = await hubFetch('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody),
    });
    const createData = (await createRes.json().catch(() => null)) as UserTokenResponse | null;
    if (!createRes.ok || !createData?.ok || !createData.user) {
      throw new Error(createData?.error || `HTTP ${createRes.status}`);
    }
    if (Array.isArray(createData.users)) {
      applyMcpClientsPayload({ users: createData.users });
    }
    if (createData.token) {
      cachePendingCustomToken(createData.user.id, createData.token);
      pendingUserIdRef.current = createData.user.id;
      onChanged?.();
      return createData.token;
    }

    // User already existed before the local store synced: rotate only if unconnected, else create fresh slot.
    if (!createData.user.lastSeenAt) {
      const rotateRes = await hubFetch(
        `/api/users/${encodeURIComponent(createData.user.id)}/rotate-token`,
        { method: 'POST' },
      );
      const rotateData = (await rotateRes.json().catch(() => null)) as UserTokenResponse | null;
      if (!rotateRes.ok || !rotateData?.ok || !rotateData.token) {
        throw new Error(rotateData?.error || `HTTP ${rotateRes.status}`);
      }
      cachePendingCustomToken(createData.user.id, rotateData.token);
      pendingUserIdRef.current = createData.user.id;
      if (Array.isArray(rotateData.users)) {
        applyMcpClientsPayload({ users: rotateData.users });
      }
      onChanged?.();
      return rotateData.token;
    }

    const fallbackRes = await hubFetch('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoName: true }),
    });
    const fallbackData = (await fallbackRes.json().catch(() => null)) as UserTokenResponse | null;
    if (!fallbackRes.ok || !fallbackData?.ok || !fallbackData.user || !fallbackData.token) {
      throw new Error(fallbackData?.error || `HTTP ${fallbackRes.status}`);
    }
    cachePendingCustomToken(fallbackData.user.id, fallbackData.token);
    pendingUserIdRef.current = fallbackData.user.id;
    if (Array.isArray(fallbackData.users)) {
      applyMcpClientsPayload({ users: fallbackData.users });
    }
    onChanged?.();
    return fallbackData.token;
  };

  const handleCopySnippet = async (format: SettingsMcpSnippetFormat) => {
    if (provisioning) return;
    setProvisioning(true);
    setError(null);
    try {
      const token = await provisionOrReuseToken();
      const snippet = buildAuthenticatedMcpSnippet(format, endpoint, token);
      if (await copy(snippet)) {
        announce(t('settings.externalAgent.copiedSnippetAria'), { politeness: 'polite' });
      }
    } catch (err) {
      setError(
        formatUserError(err, {
          fallbackMessage: t('settings.externalAgent.copyError'),
          locale,
          context: 'connection',
        }),
      );
    } finally {
      setProvisioning(false);
    }
  };

  const handleCopyBareUrl = async () => {
    if (await copy(endpoint)) {
      announce(t('settings.externalAgent.copiedEndpointAria'), { politeness: 'polite' });
    }
  };

  const commitClientPermissions = async (
    row: McpClientPermissionRow,
    next: EffectiveClientPermissions,
  ) => {
    if (savingClients[row.id]) return;
    setOptimisticPerms((prev) => ({ ...prev, [row.id]: next }));
    setSavingClients((prev) => ({ ...prev, [row.id]: true }));
    setClientErrors((prev) => {
      if (!(row.id in prev)) return prev;
      const copyMap = { ...prev };
      delete copyMap[row.id];
      return copyMap;
    });

    try {
      const res = await hubFetch(`/api/users/${encodeURIComponent(row.id)}/permissions`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trustLevel: next.trustLevel,
          permissions: {
            desktopControl: next.desktopControl,
            shellExec: next.shellExec,
            systemAdmin: false,
          },
        }),
      });
      const data = (await res.json().catch(() => null)) as UserPermissionsResponse | null;
      if (!res.ok || !data?.ok) {
        setOptimisticPerms((prev) => {
          const copyMap = { ...prev };
          delete copyMap[row.id];
          return copyMap;
        });
        setClientErrors((prev) => ({
          ...prev,
          [row.id]: formatUserError(data?.error || `HTTP ${res.status}`, {
            fallbackMessage: t('settings.externalAgent.permission.saveError', {
              name: row.displayName,
            }),
            locale,
            context: 'connection',
          }),
        }));
        return;
      }

      if (Array.isArray(data.users)) {
        applyMcpClientsPayload({ users: data.users });
      }
      setOptimisticPerms((prev) => {
        const copyMap = { ...prev };
        delete copyMap[row.id];
        return copyMap;
      });
      announce(
        t('settings.externalAgent.permission.savedAria', { name: row.displayName }),
        { politeness: 'polite' },
      );
      onChanged?.();
    } catch (err) {
      setOptimisticPerms((prev) => {
        const copyMap = { ...prev };
        delete copyMap[row.id];
        return copyMap;
      });
      setClientErrors((prev) => ({
        ...prev,
        [row.id]: formatUserError(err, {
          fallbackMessage: t('settings.externalAgent.permission.saveError', {
            name: row.displayName,
          }),
          locale,
          context: 'connection',
        }),
      }));
    } finally {
      setSavingClients((prev) => {
        const copyMap = { ...prev };
        delete copyMap[row.id];
        return copyMap;
      });
    }
  };

  const handleTrustLevelChange = (row: McpClientPermissionRow, nextLevel: ClientTrustLevel) => {
    const current = optimisticPerms[row.id] ?? resolveUserPermissions(row.user);
    if (current.trustLevel === nextLevel) return;
    if (nextLevel === 'readonly') {
      void commitClientPermissions(row, {
        trustLevel: 'readonly',
        desktopControl: false,
        shellExec: false,
        systemAdmin: false,
      });
    } else {
      void commitClientPermissions(row, {
        trustLevel: 'collaborator',
        desktopControl: true,
        shellExec: true,
        systemAdmin: false,
      });
    }
  };

  const handleCapabilityToggle = (
    row: McpClientPermissionRow,
    capability: 'desktopControl' | 'shellExec',
    checked: boolean,
  ) => {
    const current = optimisticPerms[row.id] ?? resolveUserPermissions(row.user);
    const nextDesktopControl = capability === 'desktopControl' ? checked : current.desktopControl;
    const nextShellExec = capability === 'shellExec' ? checked : current.shellExec;
    const nextTrustLevel: ClientTrustLevel =
      !nextDesktopControl && !nextShellExec ? 'readonly' : 'collaborator';
    void commitClientPermissions(row, {
      trustLevel: nextTrustLevel,
      desktopControl: nextDesktopControl,
      shellExec: nextShellExec,
      systemAdmin: false,
    });
  };

  const copyMenuContent = (
    <DropdownMenu.Content
      className="hi0-macset__copy-menu arc-ui"
      side="bottom"
      align="end"
      sideOffset={6}
      collisionPadding={10}
      style={{ zIndex: 5400 }}
    >
      <DropdownMenu.Item
        className="hi0-macset__copy-item"
        data-action="copy-mcp-standard"
        disabled={provisioning}
        onSelect={() => {
          void handleCopySnippet('standard');
        }}
      >
        <span className="hi0-macset__copy-item-icon" aria-hidden="true">
          <FileJson size={14} strokeWidth={1.85} />
        </span>
        <span className="hi0-macset__copy-item-body">
          <span className="hi0-macset__copy-item-title">
            {t('settings.externalAgent.copyStandardLabel')}
          </span>
          <span className="hi0-macset__copy-item-sub">
            {t('settings.externalAgent.copyStandardDesc')}
          </span>
        </span>
      </DropdownMenu.Item>

      <DropdownMenu.Item
        className="hi0-macset__copy-item"
        data-action="copy-mcp-vscode"
        disabled={provisioning}
        onSelect={() => {
          void handleCopySnippet('vscode');
        }}
      >
        <span className="hi0-macset__copy-item-icon" aria-hidden="true">
          <Code2 size={14} strokeWidth={1.85} />
        </span>
        <span className="hi0-macset__copy-item-body">
          <span className="hi0-macset__copy-item-title">
            {t('settings.externalAgent.copyVsCodeLabel')}
          </span>
          <span className="hi0-macset__copy-item-sub">
            {t('settings.externalAgent.copyVsCodeDesc')}
          </span>
        </span>
      </DropdownMenu.Item>

      <DropdownMenu.Separator className="hi0-macset__copy-sep" />

      <DropdownMenu.Item
        className="hi0-macset__copy-item"
        data-action="copy-mcp-bare-url"
        onSelect={() => {
          void handleCopyBareUrl();
        }}
      >
        <span className="hi0-macset__copy-item-icon" aria-hidden="true">
          <Link2 size={14} strokeWidth={1.85} />
        </span>
        <span className="hi0-macset__copy-item-body">
          <span className="hi0-macset__copy-item-title">
            {t('settings.externalAgent.copyBareUrlLabel')}
          </span>
          <span className="hi0-macset__copy-item-sub">
            {t('settings.externalAgent.copyBareUrlDesc', { endpoint })}
          </span>
        </span>
      </DropdownMenu.Item>

      {onOpenConnectApps ? (
        <>
          <DropdownMenu.Separator className="hi0-macset__copy-sep" />
          <DropdownMenu.Item
            className="hi0-macset__copy-item"
            data-action="open-connect-ai-apps"
            onSelect={() => {
              onOpenConnectApps();
            }}
          >
            <span className="hi0-macset__copy-item-icon" aria-hidden="true">
              <PlugZap size={14} strokeWidth={1.85} />
            </span>
            <span className="hi0-macset__copy-item-body">
              <span className="hi0-macset__copy-item-title">
                {t('settings.externalAgent.openConnectDrawer')}
              </span>
            </span>
          </DropdownMenu.Item>
        </>
      ) : null}
    </DropdownMenu.Content>
  );

  return (
    <div
      className="hi0-macset__row-block"
      data-setting="external-agent-access"
      data-enabled={enabled}
    >
      <div className="hi0-macset__row">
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
        <div className="hi0-macset__row-right hi0-macset__row-right--tight">
          {enabled && mcpStore.loaded ? (
            <Badge size="sm" tone={statusTone} data-mcp-status={statusTone}>
              {statusLabel}
            </Badge>
          ) : null}
          {enabled ? (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="hi0-macset__icon-act hi0-macset__copy-trigger"
                  data-action="copy-mcp-endpoint"
                  data-copied={copied || undefined}
                  disabled={provisioning}
                  aria-label={
                    copied
                      ? t('settings.externalAgent.copiedSnippetAria')
                      : t('settings.externalAgent.copyMenuAria')
                  }
                  title={
                    copied
                      ? t('common.copied')
                      : t('settings.externalAgent.copyMenuTitle')
                  }
                >
                  {provisioning ? (
                    <LoaderCircle size={13.5} strokeWidth={2} className="hi0-spin" aria-hidden="true" />
                  ) : copied ? (
                    <Check size={14} strokeWidth={2.2} aria-hidden="true" />
                  ) : (
                    <Copy size={13.5} strokeWidth={1.8} aria-hidden="true" />
                  )}
                  <ChevronDown size={11} strokeWidth={2} aria-hidden="true" />
                </Button>
              </DropdownMenu.Trigger>
              {typeof document === 'undefined' ? (
                copyMenuContent
              ) : (
                <DropdownMenu.Portal>{copyMenuContent}</DropdownMenu.Portal>
              )}
            </DropdownMenu.Root>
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

      {enabled && clientRows.length > 0 ? (
        <div className="hi0-macset__mcp-clients" data-mcp-clients-panel="true">
          <DisclosureButton
            className="hi0-macset__mcp-clients-header"
            data-action="toggle-mcp-clients-list"
            expanded={clientsExpanded}
            aria-label={
              clientsExpanded
                ? t('settings.externalAgent.collapseClientsAria')
                : t('settings.externalAgent.expandClientsAria')
            }
            onClick={() => setClientsExpanded((prev) => !prev)}
          >
            <span className="hi0-macset__mcp-clients-title">
              {t('settings.externalAgent.connectedClients')}
            </span>
            <span className="hi0-macset__mcp-clients-chev" aria-hidden="true">
              {clientsExpanded ? (
                <ChevronDown size={13} strokeWidth={2} />
              ) : (
                <ChevronRight size={13} strokeWidth={2} />
              )}
            </span>
          </DisclosureButton>

          {clientsExpanded ? (
            <div className="hi0-macset__mcp-clients-list">
              {clientRows.map((row) => {
                const perms = optimisticPerms[row.id] ?? resolveUserPermissions(row.user);
                const isReadonly = perms.trustLevel === 'readonly';
                const isSavingClient = Boolean(savingClients[row.id]);
                const rowError = clientErrors[row.id];

                return (
                  <div
                    key={row.id}
                    className="hi0-macset__mcp-client-row"
                    data-mcp-client-id={row.id}
                    data-trust-level={perms.trustLevel}
                  >
                    <div className="hi0-macset__mcp-client-top">
                      <div className="hi0-macset__mcp-client-identity">
                        <span className="hi0-macset__mcp-client-name">{row.displayName}</span>
                        <Badge
                          size="sm"
                          tone={row.status === 'connected' ? 'success' : 'warning'}
                          data-client-status={row.status}
                        >
                          {row.status === 'connected'
                            ? t('settings.mcp.status.connected')
                            : t('settings.mcp.status.awaitingHandshake')}
                        </Badge>
                      </div>
                      <SegmentedControl
                        className="hi0-macset__mcp-trust-segment"
                        label={t('settings.externalAgent.trustLevelAria', {
                          name: row.displayName,
                        })}
                        value={perms.trustLevel}
                        options={[
                          {
                            value: 'collaborator',
                            label: t('settings.externalAgent.trustLevel.collaborator'),
                          },
                          {
                            value: 'readonly',
                            label: t('settings.externalAgent.trustLevel.readonly'),
                          },
                        ]}
                        onValueChange={(nextValue) => {
                          if (!isSavingClient && (nextValue === 'collaborator' || nextValue === 'readonly')) {
                            handleTrustLevelChange(row, nextValue);
                          }
                        }}
                      />
                    </div>

                    <div className="hi0-macset__mcp-client-caps">
                      <div
                        className="hi0-macset__mcp-cap-item"
                        data-disabled={isReadonly || isSavingClient || undefined}
                      >
                        <Switch
                          data-control="client-desktop-control-switch"
                          label={t('settings.externalAgent.permission.desktopControl')}
                          checked={perms.desktopControl}
                          disabled={isReadonly || isSavingClient}
                          onCheckedChange={(checked) =>
                            handleCapabilityToggle(row, 'desktopControl', checked)
                          }
                        />
                      </div>

                      <div
                        className="hi0-macset__mcp-cap-item"
                        data-disabled={isReadonly || isSavingClient || undefined}
                      >
                        <Switch
                          data-control="client-shell-exec-switch"
                          label={t('settings.externalAgent.permission.shellExec')}
                          checked={perms.shellExec}
                          disabled={isReadonly || isSavingClient}
                          onCheckedChange={(checked) =>
                            handleCapabilityToggle(row, 'shellExec', checked)
                          }
                        />
                      </div>

                      <div
                        className="hi0-macset__mcp-cap-item hi0-macset__mcp-cap-item--locked"
                        data-disabled="true"
                        title={t('settings.externalAgent.permission.adminOnlyHint')}
                      >
                        <Switch
                          data-control="client-system-admin-switch"
                          aria-label={t('settings.externalAgent.permission.systemAdmin')}
                          checked={false}
                          disabled
                        />
                        <span className="hi0-macset__mcp-cap-locked-label">
                          <span>{t('settings.externalAgent.permission.systemAdmin')}</span>
                          <Lock size={12} strokeWidth={2} aria-hidden="true" />
                          <span className="hi0-macset__mcp-cap-locked-hint">
                            {t('settings.externalAgent.permission.adminOnly')}
                          </span>
                        </span>
                      </div>
                    </div>

                    {rowError ? (
                      <div className="hi0-macset__row-error" role="alert">
                        <span>{rowError.message}</span>
                        <TechnicalDetailsDisclosure compact details={rowError.technicalDetail} />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
