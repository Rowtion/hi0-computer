import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Bot, Check, ChevronLeft, Copy, LoaderCircle, Plus, X } from 'lucide-react';
import { Hi0ComputerMark } from '../components/Hi0BootLogo';
import { useI18n } from '../i18n';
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

export interface IslandCustomAgentUser {
  id: string;
  displayName: string;
  color: string;
  enabled: boolean;
  connected?: boolean;
}

export interface DynamicIslandConnectViewProps {
  clients: HostMcpClientStatus[];
  customUsers: IslandCustomAgentUser[];
  onClose: () => void;
  onAgentChanged?: () => void;
}

function resolveOrbToneClass(avClass?: string): string {
  if (avClass === 'hi0-ob-av-claude') return 'hi0-di-orb--claude';
  if (avClass === 'hi0-ob-av-light') return 'hi0-di-orb--light';
  return 'hi0-di-orb--dark';
}

export function DynamicIslandConnectView({
  clients,
  customUsers,
  onClose,
  onAgentChanged,
}: DynamicIslandConnectViewProps) {
  const { t, tp, locale } = useI18n();

  const [localClients, setLocalClients] = useState<HostMcpClientStatus[]>(clients);
  const [localCustomUsers, setLocalCustomUsers] = useState<IslandCustomAgentUser[]>(customUsers);
  const [subView, setSubView] = useState<'grid' | 'custom'>('grid');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [hintText, setHintText] = useState<string>('');
  const [hintTone, setHintTone] = useState<'idle' | 'ok' | 'error'>('idle');
  const [focusedClientId, setFocusedClientId] = useState<BuiltinClientId | null>(null);

  // Inline custom Agent self-connect prompt state
  const [customName, setCustomName] = useState('');
  const [creatingCustom, setCreatingCustom] = useState(false);
  const [customSnippet, setCustomSnippet] = useState<string | null>(null);
  const [activeCustomUserId, setActiveCustomUserId] = useState<string | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);

  useEffect(() => {
    setLocalClients(clients);
  }, [clients]);

  useEffect(() => {
    setLocalCustomUsers(customUsers);
  }, [customUsers]);

  // Show ONLY auto-detected installed built-in clients (plus any already-connected ones).
  const detectedClients = useMemo(
    () =>
      localClients
        .filter((c) => c.detected || c.connected)
        .sort((a, b) => {
          if (a.connected !== b.connected) return a.connected ? -1 : 1;
          return 0;
        }),
    [localClients],
  );

  const connectedCount = useMemo(() => {
    const builtinConn = localClients.filter((c) => c.connected).length;
    const customConn = localCustomUsers.filter((u) => u.enabled && Boolean(u.connected)).length;
    return builtinConn + customConn;
  }, [localClients, localCustomUsers]);

  // Poll handshake status live while waiting on the custom Agent prompt screen
  useEffect(() => {
    if (subView !== 'custom' || !activeCustomUserId) return;
    let cancelled = false;
    const pollClients = async () => {
      try {
        const res = await fetch('/api/mcp/clients');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          ok?: boolean;
          clients?: HostMcpClientStatus[];
          users?: Array<{
            id: string;
            displayName: string;
            role: 'admin' | 'agent';
            source?: 'builtin' | 'mcp-host' | 'manual';
            enabled: boolean;
            color: string;
            lastSeenAt: number | null;
          }>;
        };
        if (cancelled || !data.ok || !Array.isArray(data.users)) return;
        const nextClients = Array.isArray(data.clients) ? data.clients : localClients;
        const builtinIds = new Set(nextClients.map((c) => c.userId));
        const nextCustomUsers: IslandCustomAgentUser[] = data.users
          .filter(
            (u) =>
              u.role === 'agent' &&
              u.enabled &&
              !builtinIds.has(u.id) &&
              (u.source !== 'mcp-host' || Boolean(u.lastSeenAt)),
          )
          .map((u) => ({
            id: u.id,
            displayName: u.displayName || u.id,
            color: u.color || '#4c95f5',
            enabled: u.enabled,
            connected: Boolean(u.lastSeenAt),
          }));
        setLocalClients(nextClients);
        setLocalCustomUsers(nextCustomUsers);
        const activeUser = nextCustomUsers.find((u) => u.id === activeCustomUserId);
        if (activeUser?.connected) {
          onAgentChanged?.();
        }
      } catch {
        // Ignore transient poll errors
      }
    };
    const timer = window.setInterval(() => void pollClients(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [subView, activeCustomUserId, localClients, onAgentChanged]);

  const activePreviewId: BuiltinClientId | null = useMemo(() => {
    if (focusedClientId && focusedClientId in BUILTIN_AGENT_META) return focusedClientId;
    const firstConnected = detectedClients.find((c) => c.connected);
    if (firstConnected) return firstConnected.id;
    return null;
  }, [detectedClients, focusedClientId]);

  const activePreviewMeta = activePreviewId ? BUILTIN_AGENT_META[activePreviewId] : null;
  const totalOrbs = detectedClients.length + localCustomUsers.length + 1; // +1 for "+ Custom MCP"
  const gridLayout = totalOrbs <= 4 ? 'row' : totalOrbs <= 6 ? 'three' : 'four';
  const scrollable = totalOrbs > 8;

  async function handleToggleClient(client: HostMcpClientStatus) {
    if (busyId) return;
    setBusyId(client.id);
    setFocusedClientId(client.id);
    setHintTone('idle');
    setHintText('');
    try {
      const res = client.connected
        ? await fetch(`/api/mcp/clients/${encodeURIComponent(client.id)}`, { method: 'DELETE' })
        : await fetch(`/api/mcp/clients/${encodeURIComponent(client.id)}/install`, { method: 'POST' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        clients?: HostMcpClientStatus[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setHintTone('error');
        setHintText(data.error || t('drawer.connect.error'));
        return;
      }
      if (Array.isArray(data.clients)) {
        setLocalClients(data.clients);
      } else {
        setLocalClients((prev) =>
          prev.map((c) => (c.id === client.id ? { ...c, connected: !client.connected } : c)),
        );
      }
      onAgentChanged?.();
    } catch {
      setHintTone('error');
      setHintText(t('drawer.connect.error'));
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreateCustom(ev: FormEvent) {
    ev.preventDefault();
    if (creatingCustom) return;
    setCreatingCustom(true);
    setCustomError(null);
    try {
      // When viewing an existing custom agent, rotate its token & regenerate its prompt instead of creating a duplicate.
      if (activeCustomUserId) {
        const rotateRes = await fetch(
          `/api/users/${encodeURIComponent(activeCustomUserId)}/rotate-token`,
          { method: 'POST' },
        );
        const rotateData = (await rotateRes.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          token?: string;
          error?: string;
        };
        if (!rotateRes.ok || !rotateData.ok || !rotateData.token) {
          setCustomError(rotateData.error || t('drawer.connect.error'));
          return;
        }
        const prompt = buildCustomAgentConnectPrompt({ token: rotateData.token, locale });
        setCustomSnippet(prompt);
        void navigator.clipboard?.writeText(prompt).catch(() => null);
        setCopiedJson(true);
        window.setTimeout(() => setCopiedJson(false), 1800);
        onAgentChanged?.();
        return;
      }

      const targetName =
        customName.trim() ||
        pickDefaultCustomAgentName(localCustomUsers.map((u) => u.displayName));
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: targetName }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        user?: {
          id: string;
          displayName: string;
          color: string;
          enabled: boolean;
          lastSeenAt?: number | null;
        };
        token?: string;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.user) {
        setCustomError(data.error || t('drawer.connect.error'));
        return;
      }
      const created = data.user;
      let resolvedToken = typeof data.token === 'string' && data.token ? data.token : '';
      if (!resolvedToken) {
        const rotateRes = await fetch(
          `/api/users/${encodeURIComponent(created.id)}/rotate-token`,
          { method: 'POST' },
        );
        const rotateData = (await rotateRes.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          token?: string;
          error?: string;
        };
        if (!rotateRes.ok || !rotateData.ok || !rotateData.token) {
          setCustomError(rotateData.error || t('drawer.connect.error'));
          return;
        }
        resolvedToken = rotateData.token;
      }

      const nextCustomUser: IslandCustomAgentUser = {
        id: created.id,
        displayName: created.displayName,
        color: created.color,
        enabled: created.enabled,
        connected: Boolean(created.lastSeenAt),
      };
      setLocalCustomUsers((prev) => {
        const idx = prev.findIndex((u) => u.id === created.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = nextCustomUser;
          return copy;
        }
        return [...prev, nextCustomUser];
      });

      const prompt = buildCustomAgentConnectPrompt({ token: resolvedToken, locale });
      setCustomSnippet(prompt);
      setActiveCustomUserId(created.id);
      setCustomName('');
      void navigator.clipboard?.writeText(prompt).catch(() => null);
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1800);
      onAgentChanged?.();
    } catch {
      setCustomError(t('drawer.connect.error'));
    } finally {
      setCreatingCustom(false);
    }
  }

  function handleCopySnippet() {
    if (!customSnippet) return;
    void navigator.clipboard?.writeText(customSnippet).catch(() => null);
    setCopiedJson(true);
    window.setTimeout(() => setCopiedJson(false), 1600);
  }

  if (subView === 'custom') {
    const activeCustomUser = activeCustomUserId
      ? localCustomUsers.find((u) => u.id === activeCustomUserId) ?? null
      : null;
    const customHandshakeConnected = Boolean(activeCustomUser?.connected);

    return (
      <div className="hi0-di-custom">
        <div className="hi0-di-connect__bar">
          <button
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
          </button>
          <button
            type="button"
            className="hi0-di-micro-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={12.5} aria-hidden="true" />
          </button>
        </div>

        <h3 className="hi0-di-custom__title">{t('drawer.connect.customTitle')}</h3>

        <form className="hi0-di-custom__form" onSubmit={(ev) => void handleCreateCustom(ev)}>
          <label className="hi0-sr-only" htmlFor="hi0-di-custom-agent-name">
            {t('drawer.connect.customPlaceholder')}
          </label>
          <input
            id="hi0-di-custom-agent-name"
            type="text"
            className="hi0-di-custom__input"
            aria-label={t('drawer.connect.customPlaceholder')}
            placeholder={t('drawer.connect.customPlaceholder')}
            value={customName}
            disabled={creatingCustom || Boolean(activeCustomUserId)}
            autoFocus={!activeCustomUserId}
            onChange={(ev) => setCustomName(ev.target.value)}
          />
          <button
            type="submit"
            className="hi0-di-connect__done"
            disabled={creatingCustom}
          >
            {creatingCustom ? <LoaderCircle size={13} className="hi0-di-spin-icon" /> : null}
            <span>
              {activeCustomUserId
                ? t('drawer.connect.customRegenerate')
                : t('drawer.connect.customCreate')}
            </span>
          </button>
        </form>

        {customError ? <p className="hi0-di-connect__hint" data-tone="error">{customError}</p> : null}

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
              <button
                type="button"
                className="hi0-di-custom__copy"
                onClick={handleCopySnippet}
              >
                {copiedJson ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                <span>{copiedJson ? t('common.copied') : t('drawer.connect.customCopyJson')}</span>
              </button>
            </div>
            <pre className="hi0-di-custom__prompt">{customSnippet}</pre>
          </div>
        ) : null}

        {connectedCount > 0 ? (
          <div className="hi0-di-connect__foot">
            <span />
            <button type="button" className="hi0-di-connect__done" onClick={onClose}>
              {t('drawer.connect.done')}
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="hi0-di-connect">
      <div className="hi0-di-connect__bar">
        <span className="hi0-di-connect__status">
          <span
            className="hi0-di-status-dot"
            data-tone={connectedCount > 0 ? 'ready' : 'red'}
            aria-hidden="true"
          />
          <span>
            {connectedCount > 0
              ? tp('drawer.connect.tagConnected', connectedCount)
              : t('drawer.state.unconnected')}
          </span>
        </span>
        <button
          type="button"
          className="hi0-di-micro-btn"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          <X size={12.5} aria-hidden="true" />
        </button>
      </div>

      {/* Static hairline visual connection bridge */}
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

      {/* Auto-detected clients + Custom MCP orb with adaptive columns & bounded scroll for power users */}
      <div className="hi0-di-orb-viewport" data-scrollable={scrollable}>
        <div className="hi0-di-orb-grid" data-layout={gridLayout}>
          {detectedClients.map((client) => {
            const meta = BUILTIN_AGENT_META[client.id];
            const isBusy = busyId === client.id;
            const fullBleed = client.id === 'eve';
            return (
              <button
                key={client.id}
                type="button"
                className="hi0-di-orb-item"
                data-connected={client.connected}
                disabled={Boolean(busyId) && !isBusy}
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
                <span
                  className={`hi0-di-orb-circle ${resolveOrbToneClass(meta?.avClass)}${fullBleed ? ' hi0-di-orb-circle--full' : ''}`}
                >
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
                  <span className="hi0-di-orb-badge" aria-hidden="true">
                    <Check size={10} strokeWidth={3} />
                  </span>
                </span>
                <span className="hi0-di-orb-name">{meta?.name || client.name}</span>
              </button>
            );
          })}

          {localCustomUsers.map((u) => {
            const builtin = isBuiltinClientId(u.id) ? BUILTIN_AGENT_META[u.id] : null;
            const isConnected = u.enabled && Boolean(u.connected);
            return (
              <button
                key={u.id}
                type="button"
                className="hi0-di-orb-item"
                data-connected={isConnected}
                onClick={() => {
                  setCustomName(u.displayName);
                  setCustomSnippet(null);
                  setCustomError(null);
                  setActiveCustomUserId(u.id);
                  setSubView('custom');
                }}
              >
                <span
                  className={`hi0-di-orb-circle ${builtin ? resolveOrbToneClass(builtin.avClass) : 'hi0-di-orb--custom'}`}
                  style={!builtin && u.color ? { background: u.color } : undefined}
                >
                  {builtin ? (
                    <img
                      src={builtin.iconUrl}
                      alt=""
                      className={
                        builtin.invertIcon
                          ? 'hi0-di-orb-img hi0-di-orb-img--invert'
                          : 'hi0-di-orb-img'
                      }
                      draggable={false}
                      aria-hidden="true"
                    />
                  ) : (
                    <span className="hi0-di-orb-initials" aria-hidden="true">
                      {(u.displayName.trim().slice(0, 2) || 'AI').toUpperCase()}
                    </span>
                  )}
                  <span className="hi0-di-orb-badge" aria-hidden="true">
                    <Check size={10} strokeWidth={3} />
                  </span>
                </span>
                <span className="hi0-di-orb-name">{u.displayName}</span>
              </button>
            );
          })}

          {/* Always append "+ Custom Agent" orb */}
          <button
            type="button"
            className="hi0-di-orb-item"
            onClick={() => {
              setCustomName('');
              setCustomSnippet(null);
              setCustomError(null);
              setActiveCustomUserId(null);
              setSubView('custom');
            }}
          >
            <span className="hi0-di-orb-circle hi0-di-orb--add" aria-hidden="true">
              <Plus size={19} strokeWidth={2} />
            </span>
            <span className="hi0-di-orb-name">{t('drawer.connect.customOrb')}</span>
          </button>
        </div>
      </div>

      {hintTone === 'error' && hintText ? (
        <p className="hi0-di-connect__hint" data-tone="error">
          {hintText}
        </p>
      ) : null}

      <div className="hi0-di-connect__foot">
        <span />
        <button
          type="button"
          className="hi0-di-connect__done"
          disabled={connectedCount === 0}
          onClick={onClose}
        >
          {t('drawer.connect.done')}
        </button>
      </div>
    </div>
  );
}
