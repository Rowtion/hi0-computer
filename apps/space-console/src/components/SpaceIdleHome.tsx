import { useEffect, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Bot,
  Globe,
  KeyRound,
  Layers,
  MessageSquare,
  PlugZap,
  Send,
  Terminal,
} from 'lucide-react';
import { Button, Textarea } from '../ui';
import type { ManagedSessionSummary } from '../managed-agent/types';
import type { LiveWorkspaceOutput } from '../types/activity';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { normalizeWorkspaceRel } from '../lib/outputs-model';
import { OutputFileIcon } from './OutputFileIcon';
import './space-idle-home.css';

interface DevPortSummary {
  port: number;
  alias?: string | null;
  portlessUrl?: string;
  label?: string;
}

export interface SpaceIdleHomeProps {
  visible: boolean;
  embedMode: boolean;
  connectedAgents: ReadonlyArray<{ id: string; name: string }>;
  mcpClientsLoaded: boolean;
  recentOutputs: readonly LiveWorkspaceOutput[];
  onLaunchBrowser: () => void;
  onLaunchTerminal: () => void;
  onOpenOutputs: () => void;
  onOpenActivity: () => void;
  onOpenMcpSettings: () => void;
  onOpenOutputItem: (relPath: string, siblings: LiveWorkspaceOutput[]) => void;
  onOpenServiceUrl: (url: string) => void;
  managedConfigured?: boolean;
  managedModelLabel?: string;
  managedLatestSession?: ManagedSessionSummary | null;
  managedSending?: boolean;
  onSubmitManagedPrompt?: (text: string) => void | Promise<unknown>;
  onOpenAgentSettings?: () => void;
  onReopenManagedSession?: (sessionId: string) => void;
}

export function SpaceIdleHome({
  visible,
  embedMode,
  connectedAgents,
  mcpClientsLoaded,
  recentOutputs,
  onLaunchBrowser,
  onLaunchTerminal,
  onOpenOutputs,
  onOpenActivity,
  onOpenMcpSettings,
  onOpenOutputItem,
  onOpenServiceUrl,
  managedConfigured = false,
  managedModelLabel = '',
  managedLatestSession = null,
  managedSending = false,
  onSubmitManagedPrompt,
  onOpenAgentSettings,
  onReopenManagedSession,
}: SpaceIdleHomeProps) {
  const { t } = useI18n();
  const [devPorts, setDevPorts] = useState<DevPortSummary[]>([]);
  const [commandDraft, setCommandDraft] = useState('');

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void hubFetch('/api/dev-ports', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            ok?: boolean;
            hubPort?: number;
            ports?: Array<{
              port?: number;
              guestPort?: number;
              alias?: string | null;
              portlessUrl?: string;
              label?: string;
            }>;
          } | null,
        ) => {
          if (cancelled || !data?.ok || !Array.isArray(data.ports)) return;
          const hubPort = typeof data.hubPort === 'number' ? data.hubPort : 1108;
          const mapped: DevPortSummary[] = [];
          for (const item of data.ports) {
            const p = typeof item.port === 'number' ? item.port : item.guestPort;
            if (typeof p !== 'number' || !Number.isFinite(p)) continue;
            const alias = typeof item.alias === 'string' && item.alias.trim() ? item.alias.trim() : null;
            const url =
              typeof item.portlessUrl === 'string' && item.portlessUrl.trim()
                ? item.portlessUrl.trim()
                : `http://${alias ?? String(p)}.hi0.localhost:${hubPort}`;
            mapped.push({
              port: p,
              alias,
              portlessUrl: url,
              label: typeof item.label === 'string' ? item.label : undefined,
            });
          }
          setDevPorts(mapped.slice(0, 4));
        },
      )
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [visible]);

  if (!visible) return null;

  const fileOutputs = recentOutputs.filter((item) => !item.isDirectory).slice(0, 4);

  const handleComposerSubmit = () => {
    const clean = commandDraft.trim();
    if (!managedConfigured) {
      onOpenAgentSettings?.();
      return;
    }
    if (!clean || managedSending) return;
    setCommandDraft('');
    void onSubmitManagedPrompt?.(clean);
  };

  return (
    <section
      className="hi0-idle-home"
      aria-label={t('idle.homeAria')}
      data-embed={embedMode ? 'true' : 'false'}
    >
      <div className="hi0-idle-home__panel">
        {!embedMode && (onSubmitManagedPrompt || onOpenAgentSettings) ? (
          <div className="hi0-idle-home__composer">
            <Textarea
              label={t('managed.composerAria')}
              hideLabel
              autoGrow
              rows={2}
              maxHeightPx={136}
              value={commandDraft}
              disabled={managedSending}
              placeholder={
                managedConfigured
                  ? t('managed.composerPlaceholder')
                  : t('managed.composerUnconfiguredPlaceholder')
              }
              onChange={(ev) => setCommandDraft(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                  ev.preventDefault();
                  handleComposerSubmit();
                }
              }}
            />

            <div className="hi0-idle-home__composer-bar">
              <div className="hi0-idle-home__composer-meta">
                {managedConfigured ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onOpenAgentSettings?.()}
                  >
                    <Bot size={13} aria-hidden="true" />
                    <span>{managedModelLabel || 'Model'}</span>
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onOpenAgentSettings?.()}
                  >
                    <KeyRound size={13} aria-hidden="true" />
                    <span>{t('managed.configureModel')}</span>
                  </Button>
                )}

                {managedLatestSession && onReopenManagedSession ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onReopenManagedSession(managedLatestSession.id)}
                  >
                    <MessageSquare size={13} aria-hidden="true" />
                    <span className="hi0-idle-home__session-label">
                      {t('managed.reopenLatest', {
                        title:
                          managedLatestSession.title.trim() ||
                          t('managed.reopenSessionFallback'),
                      })}
                    </span>
                  </Button>
                ) : null}
              </div>

              <Button
                size="sm"
                variant="primary"
                loading={managedSending}
                disabled={managedConfigured ? !commandDraft.trim() : false}
                onClick={handleComposerSubmit}
              >
                <Send size={13} aria-hidden="true" />
                <span>
                  {managedConfigured ? t('managed.sendAction') : t('managed.configureModel')}
                </span>
              </Button>
            </div>
          </div>
        ) : null}

        <div className="hi0-idle-home__actions" role="group" aria-label={t('idle.quickActionsAria')}>
          <button
            type="button"
            className="hi0-idle-home__action"
            onClick={onLaunchBrowser}
          >
            <Globe size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>{t('idle.openBrowser')}</span>
          </button>

          <button
            type="button"
            className="hi0-idle-home__action"
            onClick={onLaunchTerminal}
          >
            <Terminal size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>{t('catalog.app.terminal')}</span>
          </button>

          <button
            type="button"
            className="hi0-idle-home__action"
            onClick={onOpenOutputs}
          >
            <Layers size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>{t('dock.outputs.title')}</span>
            {recentOutputs.length > 0 ? (
              <span className="hi0-idle-home__count">{recentOutputs.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            className="hi0-idle-home__action"
            onClick={onOpenActivity}
          >
            <Activity size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>{t('catalog.app.activity')}</span>
          </button>
        </div>

        {!embedMode && mcpClientsLoaded ? (
          <div className="hi0-idle-home__row">
            <span className="hi0-idle-home__label">{t('idle.agentsLabel')}</span>
            <div className="hi0-idle-home__chips">
              {connectedAgents.slice(0, 4).map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  className="hi0-idle-home__chip"
                  onClick={
                    agent.id === 'hi0-managed' && onOpenAgentSettings
                      ? onOpenAgentSettings
                      : onOpenMcpSettings
                  }
                >
                  <span className="hi0-idle-home__dot" aria-hidden="true" />
                  <span>{agent.name}</span>
                </button>
              ))}
              {!connectedAgents.some((agent) => agent.id !== 'hi0-managed') ? (
                <button
                  type="button"
                  className="hi0-idle-home__chip hi0-idle-home__chip--cta"
                  onClick={onOpenMcpSettings}
                >
                  <PlugZap size={13} strokeWidth={1.85} aria-hidden="true" />
                  <span>{t('idle.connectAgent')}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {devPorts.length > 0 ? (
          <div className="hi0-idle-home__row">
            <span className="hi0-idle-home__label">{t('idle.servicesLabel')}</span>
            <div className="hi0-idle-home__chips">
              {devPorts.map((svc) => (
                <button
                  key={svc.port}
                  type="button"
                  className="hi0-idle-home__chip hi0-idle-home__chip--mono"
                  onClick={() => svc.portlessUrl && onOpenServiceUrl(svc.portlessUrl)}
                >
                  <span className="hi0-idle-home__dot" aria-hidden="true" />
                  <span>{svc.alias ? `${svc.alias}.hi0.localhost` : `:${svc.port}`}</span>
                  <ArrowUpRight size={12} strokeWidth={1.9} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {fileOutputs.length > 0 ? (
          <div className="hi0-idle-home__outputs">
            <div className="hi0-idle-home__outputs-head">
              <span className="hi0-idle-home__label">{t('idle.recentOutputsLabel')}</span>
              <button
                type="button"
                className="hi0-idle-home__more"
                onClick={onOpenOutputs}
              >
                <span>{t('idle.viewAllOutputs')}</span>
                <ArrowUpRight size={12} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>
            <div className="hi0-idle-home__grid">
              {fileOutputs.map((item) => {
                const rel = normalizeWorkspaceRel(item.path);
                return (
                  <button
                    key={item.path}
                    type="button"
                    className="hi0-idle-home__output-card"
                    onClick={() => onOpenOutputItem(rel, fileOutputs)}
                  >
                    <OutputFileIcon name={item.name} size={18} />
                    <span className="hi0-idle-home__output-name">
                      {item.title || item.name}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
