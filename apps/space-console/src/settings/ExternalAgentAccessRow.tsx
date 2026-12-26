import { Check, ChevronDown, Code2, Copy, FileCode, FileJson, Link2, LoaderCircle, PlugZap } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import {
  applyMcpClientsPayload,
  cachePendingCustomToken,
  getPendingCustomToken,
  useMcpClientsLease,
  type McpOsUser,
} from '../stores/mcp-clients-store';
import { Badge, Button, DropdownMenu, Switch, useLiveAnnouncer } from '../ui';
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

const DEFAULT_LOCAL_MCP_ENDPOINT = 'http://127.0.0.1:1108/mcp';
const SETTINGS_MCP_USER_ID = 'settings-mcp';
const SETTINGS_MCP_DISPLAY_NAME = 'Manual MCP Client';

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
  const pendingUserIdRef = useRef<string | null>(null);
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

      <DropdownMenu.Item
        className="hi0-macset__copy-item"
        data-action="copy-mcp-zed"
        disabled={provisioning}
        onSelect={() => {
          void handleCopySnippet('zed');
        }}
      >
        <span className="hi0-macset__copy-item-icon" aria-hidden="true">
          <FileJson size={14} strokeWidth={1.85} />
        </span>
        <span className="hi0-macset__copy-item-body">
          <span className="hi0-macset__copy-item-title">
            {t('settings.externalAgent.copyZedLabel')}
          </span>
          <span className="hi0-macset__copy-item-sub">
            {t('settings.externalAgent.copyZedDesc')}
          </span>
        </span>
      </DropdownMenu.Item>

      <DropdownMenu.Item
        className="hi0-macset__copy-item"
        data-action="copy-mcp-goose"
        disabled={provisioning}
        onSelect={() => {
          void handleCopySnippet('goose');
        }}
      >
        <span className="hi0-macset__copy-item-icon" aria-hidden="true">
          <FileCode size={14} strokeWidth={1.85} />
        </span>
        <span className="hi0-macset__copy-item-body">
          <span className="hi0-macset__copy-item-title">
            {t('settings.externalAgent.copyGooseLabel')}
          </span>
          <span className="hi0-macset__copy-item-sub">
            {t('settings.externalAgent.copyGooseDesc')}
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
      className="hi0-macset__row"
      data-setting="external-agent-access"
      data-enabled={enabled}
    >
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
  );
}
