import {
  Activity,
  AlertTriangle,
  ClipboardPaste,
  Database,
  Globe,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { formatUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import {
  Badge,
  Button,
  Input,
  PasswordField,
  SegmentedControl,
  Switch,
  Textarea,
  useLiveAnnouncer,
} from '../ui';

type ExternalMcpTransport = 'stdio' | 'streamable-http' | 'sse';
type ExternalMcpConnectionState = 'connected' | 'connecting' | 'disconnected' | 'error';

interface ExternalMcpServerStatus {
  id: string;
  slug: string;
  name: string;
  transport: ExternalMcpTransport;
  enabled: boolean;
  requireApprovalForWrites: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  envKeys: string[];
  hasBearerToken: boolean;
  headerKeys: string[];
  state: ExternalMcpConnectionState;
  connected: boolean;
  toolCount: number;
  lastError: string | null;
  lastConnectedAt: number | null;
  latencyMs: number | null;
  warnings: string[];
}

interface DiscoveredToolSummary {
  name: string;
  brokerToolName: string;
  title: string;
  description: string;
  writes: boolean;
}

interface KeyValueDraft {
  id: string;
  key: string;
  value: string;
}

interface ServerFormState {
  editingId: string | null;
  transportGroup: 'remote' | 'stdio';
  remoteProtocol: 'streamable-http' | 'sse';
  name: string;
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  bearerToken: string;
  hasSavedBearerToken: boolean;
  envRows: KeyValueDraft[];
  headerRows: KeyValueDraft[];
  requireApprovalForWrites: boolean;
}

interface ExternalMcpServersPanelProps {
  active: boolean;
  onChanged?: () => void;
}

let rowSeq = 1;
function makeKvRow(key = '', value = ''): KeyValueDraft {
  rowSeq += 1;
  return { id: `kv-${rowSeq}`, key, value };
}

function createInitialFormState(): ServerFormState {
  return {
    editingId: null,
    transportGroup: 'stdio',
    remoteProtocol: 'streamable-http',
    name: '',
    command: '',
    argsText: '',
    cwd: '',
    url: '',
    bearerToken: '',
    hasSavedBearerToken: false,
    envRows: [makeKvRow()],
    headerRows: [],
    requireApprovalForWrites: true,
  };
}

function createFormStateFromServer(server: ExternalMcpServerStatus): ServerFormState {
  const isStdio = server.transport === 'stdio';
  return {
    editingId: server.id,
    transportGroup: isStdio ? 'stdio' : 'remote',
    remoteProtocol: server.transport === 'sse' ? 'sse' : 'streamable-http',
    name: server.name,
    command: server.command ?? '',
    argsText: (server.args ?? []).join(' '),
    cwd: server.cwd ?? '',
    url: server.url ?? '',
    bearerToken: '',
    hasSavedBearerToken: server.hasBearerToken,
    envRows:
      server.envKeys.length > 0
        ? server.envKeys.map((k) => makeKvRow(k, ''))
        : [makeKvRow()],
    headerRows: server.headerKeys.map((k) => makeKvRow(k, '')),
    requireApprovalForWrites: server.requireApprovalForWrites,
  };
}

function parseArgsText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseMcpJsonSnippet(raw: string): Partial<ServerFormState> {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON must be an object.');
  }

  let entryName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  let cfg: Record<string, unknown> = parsed;

  if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
    const entries = Object.entries(parsed.mcpServers as Record<string, unknown>);
    if (entries.length === 0) {
      throw new Error('mcpServers object is empty.');
    }
    const [firstKey, firstVal] = entries[0]!;
    if (!firstVal || typeof firstVal !== 'object' || Array.isArray(firstVal)) {
      throw new Error('Invalid mcpServers entry.');
    }
    entryName = entryName || firstKey;
    cfg = firstVal as Record<string, unknown>;
  }

  const rawUrl =
    typeof cfg.url === 'string'
      ? cfg.url.trim()
      : typeof cfg.serverUrl === 'string'
        ? cfg.serverUrl.trim()
        : '';
  const rawCommand = typeof cfg.command === 'string' ? cfg.command.trim() : '';
  const rawArgs = Array.isArray(cfg.args)
    ? cfg.args.filter((a): a is string => typeof a === 'string').join(' ')
    : typeof cfg.args === 'string'
      ? cfg.args
      : '';
  const rawCwd = typeof cfg.cwd === 'string' ? cfg.cwd.trim() : '';

  const envObj =
    cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
      ? (cfg.env as Record<string, unknown>)
      : null;
  const envRows = envObj
    ? Object.entries(envObj)
        .filter(([k, v]) => k.trim() && typeof v === 'string')
        .map(([k, v]) => makeKvRow(k.trim(), v as string))
    : [];

  const headersObj =
    cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)
      ? (cfg.headers as Record<string, unknown>)
      : null;
  let bearerToken = typeof cfg.bearerToken === 'string' ? cfg.bearerToken.trim() : '';
  const headerRows: KeyValueDraft[] = [];
  if (headersObj) {
    for (const [k, v] of Object.entries(headersObj)) {
      if (typeof v !== 'string' || !k.trim()) continue;
      if (k.toLowerCase() === 'authorization' && /^Bearer\s+/i.test(v)) {
        bearerToken = v.replace(/^Bearer\s+/i, '').trim();
      } else {
        headerRows.push(makeKvRow(k.trim(), v));
      }
    }
  }

  if (rawUrl) {
    const isSse =
      cfg.transport === 'sse' ||
      cfg.type === 'sse' ||
      /\/sse(?:$|\?)/i.test(rawUrl);
    return {
      name: entryName || new URL(rawUrl).hostname,
      transportGroup: 'remote',
      remoteProtocol: isSse ? 'sse' : 'streamable-http',
      url: rawUrl,
      bearerToken,
      headerRows,
    };
  }

  if (rawCommand) {
    return {
      name: entryName || rawCommand,
      transportGroup: 'stdio',
      command: rawCommand,
      argsText: rawArgs,
      cwd: rawCwd,
      envRows: envRows.length > 0 ? envRows : [makeKvRow()],
    };
  }

  throw new Error('JSON must define either "command" (Local Stdio) or "url" (Remote HTTP).');
}

function getServerIcon(server: ExternalMcpServerStatus) {
  const lower = `${server.name} ${server.command ?? ''} ${(server.args ?? []).join(' ')}`.toLowerCase();
  if (lower.includes('postgres') || lower.includes('sqlite') || lower.includes('mysql') || lower.includes('db')) {
    return <Database size={17} strokeWidth={1.85} />;
  }
  if (server.transport === 'stdio') {
    return <Terminal size={17} strokeWidth={1.85} />;
  }
  if (server.transport === 'sse' || server.transport === 'streamable-http') {
    return <Globe size={17} strokeWidth={1.85} />;
  }
  return <Server size={17} strokeWidth={1.85} />;
}

export function ExternalMcpServersPanel({ active, onChanged }: ExternalMcpServersPanelProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();

  const [servers, setServers] = useState<ExternalMcpServerStatus[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [showJsonPaste, setShowJsonPaste] = useState(false);
  const [jsonInput, setJsonInput] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [form, setForm] = useState<ServerFormState>(() => createInitialFormState());
  const [saving, setSaving] = useState(false);
  const [testingDraft, setTestingDraft] = useState(false);
  const [testingRowId, setTestingRowId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [formFeedback, setFormFeedback] = useState<{
    tone: 'ok' | 'error';
    text: string;
    tools?: DiscoveredToolSummary[];
    warnings?: string[];
  } | null>(null);
  const [rowFeedback, setRowFeedback] = useState<{
    serverId: string;
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);

  const loadServers = useCallback(async () => {
    try {
      const res = await hubFetch('/api/mcp/servers');
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        servers?: ExternalMcpServerStatus[];
      } | null;
      if (res.ok && data?.ok && Array.isArray(data.servers)) {
        setServers(data.servers);
      }
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadServers();
  }, [active, loadServers]);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await loadServers();
    } finally {
      setRefreshing(false);
    }
  }, [loadServers, refreshing]);

  const buildPayloadFromForm = useCallback((): Record<string, unknown> => {
    const transport: ExternalMcpTransport =
      form.transportGroup === 'stdio' ? 'stdio' : form.remoteProtocol;
    const env: Record<string, string> = {};
    for (const row of form.envRows) {
      const k = row.key.trim();
      if (k && row.value) {
        env[k] = row.value;
      }
    }
    const headers: Record<string, string> = {};
    for (const row of form.headerRows) {
      const k = row.key.trim();
      if (k && row.value) {
        headers[k] = row.value;
      }
    }
    const secrets: Record<string, unknown> = {};
    if (Object.keys(env).length > 0) secrets.env = env;
    if (Object.keys(headers).length > 0) secrets.headers = headers;
    if (form.bearerToken.trim()) secrets.bearerToken = form.bearerToken.trim();

    return {
      ...(form.editingId ? { id: form.editingId } : {}),
      name: form.name.trim(),
      transport,
      requireApprovalForWrites: form.requireApprovalForWrites,
      ...(transport === 'stdio'
        ? {
            command: form.command.trim(),
            args: parseArgsText(form.argsText),
            ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
          }
        : {
            url: form.url.trim(),
          }),
      ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    };
  }, [form]);

  const handleOpenAddForm = useCallback(() => {
    setForm(createInitialFormState());
    setFormFeedback(null);
    setShowJsonPaste(false);
    setJsonInput('');
    setJsonError(null);
    setShowForm(true);
  }, []);

  const handleEditServer = useCallback((server: ExternalMcpServerStatus) => {
    setForm(createFormStateFromServer(server));
    setFormFeedback(null);
    setShowJsonPaste(false);
    setJsonInput('');
    setJsonError(null);
    setShowForm(true);
  }, []);

  const handleApplyJson = useCallback(() => {
    setJsonError(null);
    try {
      const patch = parseMcpJsonSnippet(jsonInput);
      setForm((prev) => ({
        ...prev,
        ...patch,
      }));
      setShowJsonPaste(false);
      setJsonInput('');
    } catch (err) {
      const formatted = formatUserError(err, {
        fallbackMessage: t('settings.mcp.servers.jsonInvalid'),
        locale,
      });
      setJsonError(formatted.summary);
    }
  }, [jsonInput, locale, t]);

  const handleTestDraft = useCallback(async () => {
    if (testingDraft) return;
    setTestingDraft(true);
    setFormFeedback(null);
    try {
      const payload = buildPayloadFromForm();
      const res = await hubFetch('/api/mcp/servers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        latencyMs?: number;
        toolCount?: number;
        tools?: DiscoveredToolSummary[];
        warnings?: string[];
        error?: string;
      };
      if (res.ok && data.ok) {
        const count = typeof data.toolCount === 'number' ? data.toolCount : 0;
        const ms = typeof data.latencyMs === 'number' ? data.latencyMs : 1;
        const msg = t('settings.mcp.servers.testSuccess', { count, ms });
        setFormFeedback({
          tone: 'ok',
          text: msg,
          tools: Array.isArray(data.tools) ? data.tools : [],
          warnings: Array.isArray(data.warnings) ? data.warnings : [],
        });
        announce(msg, { politeness: 'polite' });
      } else {
        const formatted = formatUserError(data.error, {
          fallbackMessage: t('settings.mcp.testFailed'),
          locale,
        });
        setFormFeedback({
          tone: 'error',
          text: formatted.summary,
          warnings: Array.isArray(data.warnings) ? data.warnings : [],
        });
        announce(formatted.summary, { politeness: 'assertive' });
      }
    } catch (err) {
      const formatted = formatUserError(err, {
        fallbackMessage: t('settings.mcp.testFailed'),
        locale,
      });
      setFormFeedback({ tone: 'error', text: formatted.summary });
      announce(formatted.summary, { politeness: 'assertive' });
    } finally {
      setTestingDraft(false);
    }
  }, [announce, buildPayloadFromForm, locale, t, testingDraft]);

  const handleSaveServer = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    setFormFeedback(null);
    try {
      const payload = buildPayloadFromForm();
      const url = form.editingId
        ? `/api/mcp/servers/${encodeURIComponent(form.editingId)}`
        : '/api/mcp/servers';
      const method = form.editingId ? 'PUT' : 'POST';
      const res = await hubFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        server?: ExternalMcpServerStatus;
        servers?: ExternalMcpServerStatus[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        const formatted = formatUserError(data.error, {
          fallbackMessage: t('settings.mcp.servers.saveError'),
          locale,
        });
        setFormFeedback({ tone: 'error', text: formatted.summary });
        announce(formatted.summary, { politeness: 'assertive' });
        return;
      }
      if (Array.isArray(data.servers)) {
        setServers(data.servers);
      } else {
        await loadServers();
      }
      setShowForm(false);
      setForm(createInitialFormState());
      setFormFeedback(null);
      announce(t('settings.mcp.servers.savedToast'), { politeness: 'polite' });
      onChanged?.();
    } catch (err) {
      const formatted = formatUserError(err, {
        fallbackMessage: t('settings.mcp.servers.saveError'),
        locale,
      });
      setFormFeedback({ tone: 'error', text: formatted.summary });
      announce(formatted.summary, { politeness: 'assertive' });
    } finally {
      setSaving(false);
    }
  }, [announce, buildPayloadFromForm, form.editingId, loadServers, locale, onChanged, saving, t]);

  const handleTestRow = useCallback(
    async (server: ExternalMcpServerStatus) => {
      if (testingRowId) return;
      setTestingRowId(server.id);
      setRowFeedback(null);
      try {
        const res = await hubFetch(`/api/mcp/servers/${encodeURIComponent(server.id)}/test`, {
          method: 'POST',
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          toolCount?: number;
          latencyMs?: number;
          servers?: ExternalMcpServerStatus[];
          error?: string;
        };
        if (Array.isArray(data.servers)) {
          setServers(data.servers);
        }
        if (res.ok && data.ok) {
          const msg = t('settings.mcp.servers.testSuccess', {
            count: typeof data.toolCount === 'number' ? data.toolCount : 0,
            ms: typeof data.latencyMs === 'number' ? data.latencyMs : 1,
          });
          setRowFeedback({ serverId: server.id, tone: 'ok', text: msg });
          announce(msg, { politeness: 'polite' });
        } else {
          const formatted = formatUserError(data.error, {
            fallbackMessage: t('settings.mcp.testFailed'),
            locale,
          });
          setRowFeedback({ serverId: server.id, tone: 'error', text: formatted.summary });
          announce(formatted.summary, { politeness: 'assertive' });
        }
      } catch (err) {
        const formatted = formatUserError(err, {
          fallbackMessage: t('settings.mcp.testFailed'),
          locale,
        });
        setRowFeedback({ serverId: server.id, tone: 'error', text: formatted.summary });
      } finally {
        setTestingRowId(null);
      }
    },
    [announce, locale, t, testingRowId],
  );

  const handleToggleServer = useCallback(
    async (server: ExternalMcpServerStatus, nextEnabled: boolean) => {
      if (togglingId) return;
      setTogglingId(server.id);
      setRowFeedback(null);
      try {
        const res = await hubFetch(`/api/mcp/servers/${encodeURIComponent(server.id)}/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: nextEnabled }),
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          servers?: ExternalMcpServerStatus[];
          error?: string;
        };
        if (Array.isArray(data.servers)) {
          setServers(data.servers);
        } else {
          await loadServers();
        }
        if (!res.ok || !data.ok) {
          const formatted = formatUserError(data.error, {
            fallbackMessage: t('settings.mcp.servers.saveError'),
            locale,
          });
          setRowFeedback({ serverId: server.id, tone: 'error', text: formatted.summary });
        } else {
          onChanged?.();
        }
      } finally {
        setTogglingId(null);
      }
    },
    [loadServers, locale, onChanged, t, togglingId],
  );

  const handleDeleteServer = useCallback(
    async (server: ExternalMcpServerStatus) => {
      if (deletingId) return;
      setDeletingId(server.id);
      setRowFeedback(null);
      try {
        const res = await hubFetch(`/api/mcp/servers/${encodeURIComponent(server.id)}`, {
          method: 'DELETE',
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          servers?: ExternalMcpServerStatus[];
          error?: string;
        };
        if (res.ok && data.ok) {
          if (Array.isArray(data.servers)) {
            setServers(data.servers);
          } else {
            await loadServers();
          }
          if (form.editingId === server.id) {
            setShowForm(false);
            setForm(createInitialFormState());
          }
          onChanged?.();
        } else {
          const formatted = formatUserError(data.error, {
            fallbackMessage: t('settings.mcp.deleteUserError'),
            locale,
          });
          setRowFeedback({ serverId: server.id, tone: 'error', text: formatted.summary });
        }
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, form.editingId, loadServers, locale, onChanged, t],
  );

  const formatServerEndpoint = (server: ExternalMcpServerStatus): string => {
    const transportLabel =
      server.transport === 'stdio'
        ? t('settings.mcp.servers.transportStdio')
        : t('settings.mcp.servers.transportHttp');
    const endpoint =
      server.transport === 'stdio'
        ? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')
        : (server.url ?? '');
    return [transportLabel, endpoint].filter(Boolean).join(' · ');
  };

  const formatServerSubtitle = (server: ExternalMcpServerStatus): string => {
    const toolsLabel = t('settings.mcp.servers.toolCount', { count: server.toolCount });
    return [formatServerEndpoint(server), toolsLabel].filter(Boolean).join(' · ');
  };

  return (
    <>
      <section className="hi0-macset__section" data-section="mcp-outbound-servers">
        <div className="hi0-macset__section-head">
          <h3 className="hi0-macset__section-label">{t('settings.mcp.servers.sectionTitle')}</h3>
          <div className="hi0-macset__mcp-head-actions">
            <Button
              size="sm"
              variant="ghost"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw
                size={13}
                className={refreshing ? 'hi0-spin' : undefined}
                aria-hidden="true"
              />
              <span>{t('common.refresh')}</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              data-action="add-mcp-server"
              onClick={handleOpenAddForm}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('settings.mcp.servers.addButton')}</span>
            </Button>
          </div>
        </div>

        <div className="hi0-macset__group">
          {!loaded && servers.length === 0 ? (
            <div className="hi0-macset__row">
              <div className="hi0-macset__row-left">
                <LoaderCircle size={15} className="hi0-spin" aria-hidden="true" />
                <span className="hi0-macset__row-sub">{t('settings.mcp.testing')}</span>
              </div>
            </div>
          ) : servers.length > 0 ? (
            servers.map((server) => {
              const isTesting = testingRowId === server.id;
              const isToggling = togglingId === server.id;
              const isDeleting = deletingId === server.id;
              const feedback = rowFeedback?.serverId === server.id ? rowFeedback : null;
              const badgeTone =
                !server.enabled
                  ? 'neutral'
                  : server.state === 'connected'
                    ? 'success'
                    : server.state === 'connecting'
                      ? 'warning'
                      : server.state === 'error'
                        ? 'danger'
                        : 'neutral';
              const badgeLabel = !server.enabled
                ? t('settings.mcp.statusDisabled')
                : server.state === 'connected'
                  ? t('settings.mcp.status.connected')
                  : server.state === 'connecting'
                    ? t('settings.mcp.servers.statusConnecting')
                    : server.state === 'error'
                      ? t('settings.mcp.servers.statusError')
                      : t('settings.mcp.status.notConnected');

              return (
                <div
                  key={server.id}
                  className="hi0-macset__row hi0-macset__row--col"
                  data-mcp-server-row={server.id}
                  data-mcp-server-state={server.state}
                >
                  <div className="hi0-macset__mcp-row-main">
                    <div className="hi0-macset__row-left">
                      <span className="hi0-macset__mcp-brand-icon" aria-hidden="true">
                        {getServerIcon(server)}
                      </span>
                      <div className="hi0-macset__row-text">
                        <span className="hi0-macset__row-title-line">
                          <span className="hi0-macset__row-title">{server.name}</span>
                          <Badge size="sm" tone={badgeTone}>
                            {badgeLabel}
                          </Badge>
                        </span>
                        <span
                          className="hi0-macset__row-sub hi0-macset__mono hi0-macset__mcp-server-sub"
                          title={formatServerSubtitle(server)}
                        >
                          <span className="hi0-macset__mcp-server-endpoint">
                            {formatServerEndpoint(server)}
                          </span>
                          <span className="hi0-macset__mcp-server-tools">
                            · {t('settings.mcp.servers.toolCount', { count: server.toolCount })}
                          </span>
                        </span>
                      </div>
                    </div>

                    <div className="hi0-macset__row-right hi0-macset__row-right--tight">
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={isTesting}
                        disabled={Boolean(testingRowId)}
                        data-action="test-mcp-server"
                        onClick={() => void handleTestRow(server)}
                      >
                        <Activity size={13} aria-hidden="true" />
                        <span>{t('settings.mcp.servers.testShort')}</span>
                      </Button>

                      <Switch
                        checked={server.enabled}
                        disabled={isToggling}
                        aria-label={t('settings.mcp.enableUserAria', { name: server.name })}
                        onCheckedChange={(next) => void handleToggleServer(server, next)}
                      />

                      <Button
                        size="sm"
                        variant="ghost"
                        className="hi0-macset__icon-act"
                        aria-label={t('settings.mcp.servers.editAria', { name: server.name })}
                        onClick={() => handleEditServer(server)}
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </Button>

                      <Button
                        size="sm"
                        variant="ghost"
                        className="hi0-macset__icon-act"
                        loading={isDeleting}
                        disabled={Boolean(deletingId)}
                        aria-label={t('settings.mcp.servers.deleteAria', { name: server.name })}
                        onClick={() => void handleDeleteServer(server)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>

                  {server.lastError && !feedback ? (
                    <div className="hi0-macset__row-error" role="alert">
                      {server.lastError}
                    </div>
                  ) : null}

                  {server.warnings.length > 0 ? (
                    <div className="hi0-macset__mcp-warn" role="status">
                      <AlertTriangle size={13} aria-hidden="true" />
                      <span>{server.warnings[0]}</span>
                    </div>
                  ) : null}

                  {feedback ? (
                    <div
                      className={
                        feedback.tone === 'error'
                          ? 'hi0-macset__row-error'
                          : 'hi0-macset__mcp-hint'
                      }
                      role={feedback.tone === 'error' ? 'alert' : 'status'}
                    >
                      {feedback.text}
                    </div>
                  ) : null}
                </div>
              );
            })
          ) : (
            <div className="hi0-macset__row">
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">{t('settings.mcp.servers.emptyTitle')}</span>
                <span className="hi0-macset__row-sub">{t('settings.mcp.servers.emptyDesc')}</span>
              </div>
            </div>
          )}
        </div>
      </section>

      {showForm ? (
        <section className="hi0-macset__section" data-section="mcp-outbound-form">
          <div className="hi0-macset__group">
            <div className="hi0-macset__row hi0-macset__row--col hi0-macset__mcp-form">
              <div className="hi0-macset__mcp-form-head">
                <h3 className="hi0-macset__mcp-form-title">
                  {form.editingId
                    ? t('settings.mcp.servers.editTitle')
                    : t('settings.mcp.servers.addTitle')}
                </h3>
                <div className="hi0-macset__mcp-head-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    data-action="toggle-paste-json"
                    onClick={() => {
                      setShowJsonPaste((prev) => !prev);
                      setJsonError(null);
                    }}
                  >
                    <ClipboardPaste size={13} aria-hidden="true" />
                    <span>{t('settings.mcp.servers.pasteJson')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="hi0-macset__icon-act"
                    aria-label={t('common.cancel')}
                    onClick={() => setShowForm(false)}
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </div>
              </div>

              {showJsonPaste ? (
                <div className="hi0-macset__mcp-json-box">
                  <Textarea
                    label={t('settings.mcp.servers.pasteJsonLabel')}
                    placeholder='{"mcpServers":{"notion":{"command":"npx","args":["-y","@notionhq/mcp-server"]}}}'
                    rows={4}
                    value={jsonInput}
                    error={jsonError ?? undefined}
                    onChange={(ev) => setJsonInput(ev.target.value)}
                  />
                  <div className="hi0-macset__mcp-form-footer">
                    <Button size="sm" variant="secondary" onClick={handleApplyJson}>
                      {t('settings.mcp.servers.applyJson')}
                    </Button>
                  </div>
                </div>
              ) : null}

              <div className="hi0-macset__mcp-seg-full">
                <SegmentedControl
                  label={t('settings.mcp.servers.transportLabel')}
                  value={form.transportGroup}
                  onValueChange={(next) =>
                    setForm((prev) => ({
                      ...prev,
                      transportGroup: next === 'remote' ? 'remote' : 'stdio',
                    }))
                  }
                  options={[
                    { value: 'remote', label: t('settings.mcp.servers.transportHttp') },
                    { value: 'stdio', label: t('settings.mcp.servers.transportStdio') },
                  ]}
                />
              </div>

              <Input
                label={t('settings.mcp.servers.nameLabel')}
                placeholder={t('settings.mcp.servers.namePlaceholder')}
                value={form.name}
                onChange={(ev) => setForm((prev) => ({ ...prev, name: ev.target.value }))}
              />

              {form.transportGroup === 'stdio' ? (
                <>
                  <div className="hi0-macset__mcp-cmd-grid">
                    <Input
                      label={t('settings.mcp.servers.commandLabel')}
                      placeholder="npx"
                      value={form.command}
                      onChange={(ev) => setForm((prev) => ({ ...prev, command: ev.target.value }))}
                    />
                    <Input
                      label={t('settings.mcp.servers.argsLabel')}
                      placeholder="-y @notionhq/mcp-server"
                      value={form.argsText}
                      onChange={(ev) => setForm((prev) => ({ ...prev, argsText: ev.target.value }))}
                    />
                  </div>

                  <div className="hi0-macset__mcp-kv-block">
                    <div className="hi0-macset__mcp-kv-head">
                      <span className="hi0-macset__mcp-field-label">
                        <KeyRound size={12} aria-hidden="true" />
                        <span>{t('settings.mcp.servers.envLabel')}</span>
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            envRows: [...prev.envRows, makeKvRow()],
                          }))
                        }
                      >
                        <Plus size={12} aria-hidden="true" />
                        <span>{t('settings.mcp.servers.addEnv')}</span>
                      </Button>
                    </div>
                    {form.envRows.map((row, idx) => (
                      <div key={row.id} className="hi0-macset__mcp-kv-row">
                        <Input
                          label={`${t('settings.mcp.servers.envKeyLabel')} ${idx + 1}`}
                          hideLabel
                          placeholder="NOTION_API_KEY"
                          value={row.key}
                          onChange={(ev) =>
                            setForm((prev) => ({
                              ...prev,
                              envRows: prev.envRows.map((r) =>
                                r.id === row.id ? { ...r, key: ev.target.value } : r,
                              ),
                            }))
                          }
                        />
                        <PasswordField
                          label={`${t('settings.mcp.servers.envValueLabel')} ${idx + 1}`}
                          hideLabel
                          placeholder={
                            form.editingId && row.key
                              ? t('settings.mcp.servers.secretSavedPlaceholder')
                              : t('settings.mcp.servers.secretValuePlaceholder')
                          }
                          value={row.value}
                          onChange={(ev) =>
                            setForm((prev) => ({
                              ...prev,
                              envRows: prev.envRows.map((r) =>
                                r.id === row.id ? { ...r, value: ev.target.value } : r,
                              ),
                            }))
                          }
                        />
                        {form.envRows.length > 1 ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="hi0-macset__icon-act"
                            aria-label={t('settings.mcp.servers.removeEnv')}
                            onClick={() =>
                              setForm((prev) => ({
                                ...prev,
                                envRows: prev.envRows.filter((r) => r.id !== row.id),
                              }))
                            }
                          >
                            <X size={13} aria-hidden="true" />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <Input
                    label={t('settings.mcp.servers.urlLabel')}
                    placeholder="https://mcp.linear.app/sse"
                    value={form.url}
                    onChange={(ev) => setForm((prev) => ({ ...prev, url: ev.target.value }))}
                  />

                  <div className="hi0-macset__mcp-protocol-row">
                    <span className="hi0-macset__mcp-field-label">
                      {t('settings.mcp.servers.protocolLabel')}
                    </span>
                    <SegmentedControl
                      label={t('settings.mcp.servers.protocolLabel')}
                      value={form.remoteProtocol}
                      onValueChange={(next) =>
                        setForm((prev) => ({
                          ...prev,
                          remoteProtocol: next === 'sse' ? 'sse' : 'streamable-http',
                        }))
                      }
                      options={[
                        { value: 'streamable-http', label: 'Streamable HTTP' },
                        { value: 'sse', label: 'SSE' },
                      ]}
                    />
                  </div>

                  <PasswordField
                    label={t('settings.mcp.servers.bearerTokenLabel')}
                    placeholder={
                      form.hasSavedBearerToken
                        ? t('settings.mcp.servers.secretSavedPlaceholder')
                        : t('settings.mcp.servers.bearerTokenPlaceholder')
                    }
                    value={form.bearerToken}
                    onChange={(ev) =>
                      setForm((prev) => ({ ...prev, bearerToken: ev.target.value }))
                    }
                  />

                  <div className="hi0-macset__mcp-kv-block">
                    <div className="hi0-macset__mcp-kv-head">
                      <span className="hi0-macset__mcp-field-label">
                        {t('settings.mcp.servers.headersLabel')}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            headerRows: [...prev.headerRows, makeKvRow()],
                          }))
                        }
                      >
                        <Plus size={12} aria-hidden="true" />
                        <span>{t('settings.mcp.servers.addHeader')}</span>
                      </Button>
                    </div>
                    {form.headerRows.map((row, idx) => (
                      <div key={row.id} className="hi0-macset__mcp-kv-row">
                        <Input
                          label={`${t('settings.mcp.servers.headerKeyLabel')} ${idx + 1}`}
                          hideLabel
                          placeholder="X-Workspace-Id"
                          value={row.key}
                          onChange={(ev) =>
                            setForm((prev) => ({
                              ...prev,
                              headerRows: prev.headerRows.map((r) =>
                                r.id === row.id ? { ...r, key: ev.target.value } : r,
                              ),
                            }))
                          }
                        />
                        <PasswordField
                          label={`${t('settings.mcp.servers.headerValueLabel')} ${idx + 1}`}
                          hideLabel
                          placeholder={
                            form.editingId && row.key
                              ? t('settings.mcp.servers.secretSavedPlaceholder')
                              : t('settings.mcp.servers.secretValuePlaceholder')
                          }
                          value={row.value}
                          onChange={(ev) =>
                            setForm((prev) => ({
                              ...prev,
                              headerRows: prev.headerRows.map((r) =>
                                r.id === row.id ? { ...r, value: ev.target.value } : r,
                              ),
                            }))
                          }
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          className="hi0-macset__icon-act"
                          aria-label={t('settings.mcp.servers.removeEnv')}
                          onClick={() =>
                            setForm((prev) => ({
                              ...prev,
                              headerRows: prev.headerRows.filter((r) => r.id !== row.id),
                            }))
                          }
                        >
                          <X size={13} aria-hidden="true" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <div className="hi0-macset__mcp-approval-row">
                <span className="hi0-macset__row-title">
                  {t('settings.mcp.servers.requireApproval')}
                </span>
                <Switch
                  checked={form.requireApprovalForWrites}
                  aria-label={t('settings.mcp.servers.requireApproval')}
                  onCheckedChange={(checked) =>
                    setForm((prev) => ({ ...prev, requireApprovalForWrites: checked }))
                  }
                />
              </div>

              {formFeedback ? (
                <div
                  className={
                    formFeedback.tone === 'error'
                      ? 'hi0-macset__row-error'
                      : 'hi0-macset__mcp-hint'
                  }
                  role={formFeedback.tone === 'error' ? 'alert' : 'status'}
                >
                  <div>{formFeedback.text}</div>
                  {formFeedback.tools && formFeedback.tools.length > 0 ? (
                    <div className="hi0-macset__mcp-tool-chips">
                      {formFeedback.tools.slice(0, 6).map((tool) => (
                        <Badge
                          key={tool.brokerToolName}
                          size="sm"
                          tone={tool.writes ? 'warning' : 'neutral'}
                        >
                          {tool.name}
                        </Badge>
                      ))}
                      {formFeedback.tools.length > 6 ? (
                        <Badge size="sm" tone="neutral">
                          +{formFeedback.tools.length - 6}
                        </Badge>
                      ) : null}
                    </div>
                  ) : null}
                  {formFeedback.warnings?.map((w, i) => (
                    <div key={i} className="hi0-macset__mcp-warn">
                      <AlertTriangle size={12} aria-hidden="true" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="hi0-macset__mcp-form-footer">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={testingDraft}
                  disabled={testingDraft || saving}
                  data-action="test-mcp-draft"
                  onClick={() => void handleTestDraft()}
                >
                  <span>{t('settings.mcp.testConnection')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={saving}
                  disabled={saving || testingDraft || !form.name.trim()}
                  data-action="save-mcp-server"
                  onClick={() => void handleSaveServer()}
                >
                  <span>{t('settings.mcp.servers.saveButton')}</span>
                </Button>
              </div>
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}
