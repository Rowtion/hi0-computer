import { Suspense, useEffect, useState } from 'react';
import {
  ArrowUpRight,
  KeyRound,
  MessageSquare,
  PlugZap,
  Send,
} from 'lucide-react';
import { Button, Textarea } from '../ui';
import { getRegisteredStageModelPopover } from '../managed-agent/stage-model-popover-registry';
import type { ManagedSessionSummary } from '../managed-agent/types';
import { loadI18nNamespace, useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { hubFetch } from '../lib/hub-auth';
import { lazyWithReload } from '../lib/lazy-with-reload';
import { useActivityLatestRun } from '../stores/activity-store';
import './space-idle-home.css';

const LazyStageModelPopover = lazyWithReload(() =>
  Promise.all([
    import('../managed-agent/StageModelPopover'),
    loadI18nNamespace('settings'),
  ]).then(([m]) => ({ default: m.StageModelPopover })),
);

interface DevPortSummary {
  port: number;
  alias?: string | null;
  portlessUrl?: string;
  label?: string;
}

export interface SpaceIdleLatestRun {
  title: string;
  stepCount?: number;
  status?: 'running' | 'ok' | 'error' | 'blocked';
}

export interface SpaceIdleHomeProps {
  visible: boolean;
  embedMode: boolean;
  connectedAgents: ReadonlyArray<{ id: string; name: string }>;
  mcpClientsLoaded: boolean;
  latestRun?: SpaceIdleLatestRun | null;
  onOpenActivity: () => void;
  onOpenMcpSettings: () => void;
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
  latestRun: latestRunProp,
  onOpenActivity,
  onOpenMcpSettings,
  onOpenServiceUrl,
  managedConfigured = false,
  managedModelLabel = '',
  managedLatestSession = null,
  managedSending = false,
  onSubmitManagedPrompt,
  onOpenAgentSettings,
  onReopenManagedSession,
}: SpaceIdleHomeProps) {
  const { t, tp, locale } = useI18n();
  const storeLatestRun = useActivityLatestRun(visible && latestRunProp === undefined);
  const latestRun: SpaceIdleLatestRun | null =
    latestRunProp !== undefined
      ? latestRunProp
      : storeLatestRun
        ? storeLatestRun.source === 'hierarchy'
          ? {
              title: storeLatestRun.hierarchyTitle || t('activity.defaultRunTitle'),
              stepCount: storeLatestRun.stepCount,
              status: storeLatestRun.status,
            }
          : storeLatestRun.entry
            ? {
                title:
                  storeLatestRun.entry.traceTitle?.trim() ||
                  formatActivitySummary(storeLatestRun.entry, locale),
                stepCount: storeLatestRun.stepCount,
                status: storeLatestRun.status,
              }
            : null
        : managedLatestSession
          ? {
              title:
                managedLatestSession.title.trim() ||
                t('managed.reopenSessionFallback'),
              status: managedLatestSession.status === 'running' ? 'running' : 'ok',
            }
          : null;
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

  const showComposer = !embedMode && Boolean(onSubmitManagedPrompt || onOpenAgentSettings);
  const showAgentsRow = !embedMode && mcpClientsLoaded;
  const showServicesRow = devPorts.length > 0;
  const latestRunTitle = latestRun?.title.trim() ?? '';
  const showLatestRunRow = Boolean(latestRunTitle);

  if (!showComposer && !showAgentsRow && !showServicesRow && !showLatestRunRow) {
    return null;
  }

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
        {showComposer ? (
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
                  (() => {
                    const RegisteredPopover = getRegisteredStageModelPopover();
                    if (RegisteredPopover) {
                      return (
                        <RegisteredPopover
                          modelLabel={managedModelLabel}
                          placement="bottom"
                          onManageProviders={onOpenAgentSettings}
                        />
                      );
                    }
                    return (
                      <Suspense fallback={null}>
                        <LazyStageModelPopover
                          modelLabel={managedModelLabel}
                          placement="bottom"
                          onManageProviders={onOpenAgentSettings}
                        />
                      </Suspense>
                    );
                  })()
                ) : (
                  <span className="hi0-idle-home__unconf-status">
                    <KeyRound size={12.5} aria-hidden="true" />
                    <span>{t('managed.noModelConfigured')}</span>
                  </span>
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
                {managedConfigured ? (
                  <Send size={13} aria-hidden="true" />
                ) : (
                  <KeyRound size={13} aria-hidden="true" />
                )}
                <span>
                  {managedConfigured ? t('managed.sendAction') : t('managed.configureModel')}
                </span>
              </Button>
            </div>
          </div>
        ) : null}

        {showAgentsRow ? (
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

        {showServicesRow ? (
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

        {showLatestRunRow ? (
          <div className="hi0-idle-home__row hi0-idle-home__row--latest">
            <div className="hi0-idle-home__latest-meta">
              <span className="hi0-idle-home__label">{t('idle.latestRunLabel')}</span>
              <span className="hi0-idle-home__latest-summary" title={latestRunTitle}>
                {latestRunTitle}
                {typeof latestRun?.stepCount === 'number' && latestRun.stepCount > 0
                  ? ` · ${tp('activity.run.steps', latestRun.stepCount)}`
                  : ''}
              </span>
            </div>
            <button
              type="button"
              className="hi0-idle-home__activity-link"
              onClick={onOpenActivity}
            >
              {t('idle.openActivity')}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
