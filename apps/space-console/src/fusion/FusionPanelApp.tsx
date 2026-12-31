import './fusion-shell.css';
import type { FusionPanelTab } from '@hi0/protocol';
import { normalizeFusionPanelTab } from '@hi0/protocol';
import {
  FolderOpen,
  Globe,
  Layers,
  MessageSquare,
  Monitor,
  Settings,
  Square,
  Terminal,
  Wrench,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import { useDocumentTheme } from '../lib/use-document-theme';
import { openInFinder } from '../settings/space-types';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { useArtifactsListState } from '../artifacts/artifacts-list-store';
import type { ArtifactSummaryItem } from '../artifacts/artifacts-list-store';
import {
  useManagedAgentActions,
  useManagedAgentShell,
  useManagedSessionStreaming,
} from '../managed-agent/useManagedAgent';
import { Button, ChromeButton } from '../ui';

const LazyHi0ImPanel = lazy(() =>
  import('../managed-agent/Hi0ImPanel').then((m) => ({ default: m.Hi0ImPanel })),
);
const LazyArtifactsLibraryWindow = lazy(() =>
  import('../artifacts/ArtifactsLibraryWindow').then((m) => ({
    default: m.ArtifactsLibraryWindow,
  })),
);
const LazySettingsModal = lazy(() =>
  import('../settings/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);

interface FusionPanelAppProps {
  initialTab: FusionPanelTab;
}

/**
 * Layer 3 of Hi0 Native Fusion (`/?fusion=panel`).
 * On-demand MD3 frosted-glass Spotlight-style panel uniting real Chat/Tasks (`Hi0ImPanel`),
 * real Artifacts Library (`ArtifactsLibraryWindow`), Workshop launchers, and real `SettingsModal`.
 * Esc dismisses cleanly; mac-shell automatically unloads the hidden WKWebView after grace period.
 */
export function FusionPanelApp({ initialTab }: FusionPanelAppProps) {
  const { t } = useI18n();
  const docTheme = useDocumentTheme();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();
  const managed = useManagedAgentShell(true);
  const managedActions = useManagedAgentActions();
  const artifactsState = useArtifactsListState();

  const [activeTab, setActiveTab] = useState<FusionPanelTab>(initialTab);
  const [themePref, setThemePref] = useState<'light' | 'dark' | 'system'>(() => {
    try {
      const saved = window.localStorage.getItem('hi0.theme');
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // Ignore storage error
    }
    return 'system';
  });

  const activeSession =
    managed.selectedSession ??
    (managed.mainSessionId ? managed.sessionDetails[managed.mainSessionId] ?? null : null) ??
    managed.activeSession;
  const activeStreaming = useManagedSessionStreaming(activeSession?.id ?? null);
  const runningSessions = useMemo(
    () => managed.sessions.filter((s) => s.status === 'running'),
    [managed.sessions],
  );

  // Sync tab selection from native shell commands & dismiss cleanly on Esc
  useEffect(() => {
    const onNativeCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command?: string; tab?: string }>).detail;
      if (detail?.command === 'set-panel-tab' && detail.tab) {
        setActiveTab(normalizeFusionPanelTab(detail.tab));
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        window.hi0Native?.fusion?.hidePanel();
      }
    };
    window.addEventListener('hi0-fusion-command', onNativeCommand);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('hi0-fusion-command', onNativeCommand);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const openArtifactWindow = useCallback((artifact: ArtifactSummaryItem) => {
    const urlPath = `/?artifact=${encodeURIComponent(artifact.id)}&nativeWindow=1`;
    if (window.hi0Native?.fusion) {
      window.hi0Native.fusion.openWindow({
        kind: 'artifact',
        windowId: `artifact:${artifact.id}`,
        title: artifact.title,
        urlPath,
        width: 1120,
        height: 760,
      });
      window.hi0Native.fusion.hidePanel();
      return;
    }
    window.open(urlPath, '_blank', 'noopener');
  }, []);

  const openBrowserWindow = useCallback(() => {
    if (window.hi0Native?.fusion) {
      window.hi0Native.fusion.openWindow({
        kind: 'browser',
        windowId: 'browser',
        title: t('fusion.browser.title'),
        urlPath: '/?fusion=browser',
        width: 1220,
        height: 820,
      });
      window.hi0Native.fusion.hidePanel();
      return;
    }
    window.open('/?fusion=browser', '_blank', 'noopener');
  }, [t]);

  const openTerminalWindow = useCallback(async () => {
    await hubMutate('/api/apps/launch', { method: 'POST', json: { app: 'foot' } });
    if (window.hi0Native?.fusion) {
      window.hi0Native.fusion.openWindow({
        kind: 'wayland',
        windowId: 'wayland:foot',
        title: 'foot',
        urlPath: '/?fusion=wayland&surface=foot',
        width: 980,
        height: 660,
      });
      window.hi0Native.fusion.hidePanel();
      return;
    }
    window.open('/?fusion=wayland&surface=foot', '_blank', 'noopener');
  }, []);

  const handleOpenSpaceFinder = useCallback(async () => {
    const opened = await openInFinder();
    if (!opened) {
      setActiveTab('workshop');
    }
  }, []);

  const applyTheme = useCallback((next: 'light' | 'dark') => {
    document.documentElement.dataset.theme = next;
    document.documentElement.dataset.hi0Theme = next;
    document.documentElement.style.colorScheme = next;
    window.hi0Native?.setTheme?.(next);
  }, []);

  return (
    <div className="hi0-fusion-panel" data-testid="fusion-panel-root">
      <header className="hi0-fusion-panel__header">
        <div className="hi0-fusion-panel__tabs" role="tablist">
          {(
            [
              ['chat', MessageSquare, t('fusion.panel.tabChat')],
              ['artifacts', Layers, t('fusion.panel.tabArtifacts')],
              ['workshop', Wrench, t('fusion.panel.tabWorkshop')],
              ['settings', Settings, t('fusion.panel.tabSettings')],
            ] as const
          ).map(([id, Icon, label]) => (
            <ChromeButton
              key={id}
              role="tab"
              aria-selected={activeTab === id}
              data-active={activeTab === id ? 'true' : 'false'}
              data-testid={`fusion-panel-tab-${id}`}
              className="hi0-fusion-panel__tab"
              onClick={() => setActiveTab(id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{label}</span>
            </ChromeButton>
          ))}
        </div>
        <span className="hi0-fusion-panel__esc">{t('fusion.panel.escClose')}</span>
      </header>

      <div className="hi0-fusion-panel__body">
        {activeTab === 'chat' ? (
          <>
            {runningSessions.length > 0 ? (
              <div className="hi0-fusion-tasks-strip">
                {runningSessions.map((sess) => (
                  <div key={sess.id} className="hi0-fusion-task-item">
                    <span>{sess.title || sess.id}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void managedActions.cancel(sess.id)}
                    >
                      <Square size={11} aria-hidden="true" />
                      <span>{t('fusion.panel.stopTask')}</span>
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            <Suspense fallback={null}>
              <LazyHi0ImPanel
                configured={managed.configured}
                session={activeSession}
                streaming={activeStreaming}
                sending={managed.sending}
                lastError={managed.lastError}
                onOpenArtifact={(artifactId, meta) => {
                  openArtifactWindow({
                    id: artifactId,
                    title: meta?.title || artifactId,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                    latestVersion: 1,
                    capabilities: [],
                    previewUrl: meta?.previewUrl ?? null,
                  });
                }}
                onSendPrompt={(text, mode, sid, images) =>
                  managedActions.sendPrompt(text, mode, {
                    sessionId: sid ?? activeSession?.id ?? null,
                    images,
                  })
                }
                onCancel={(sid) => managedActions.cancel(sid ?? activeSession?.id ?? null)}
                onAnswerQuestion={(reqId, answers, action, sid) =>
                  managedActions.answerQuestion(
                    reqId,
                    answers,
                    action,
                    sid ?? activeSession?.id ?? null,
                  )
                }
                onOpenAgentSettings={() => setActiveTab('settings')}
              />
            </Suspense>
          </>
        ) : null}

        {activeTab === 'artifacts' ? (
          <Suspense fallback={null}>
            <LazyArtifactsLibraryWindow
              open
              artifacts={artifactsState.items}
              status={artifactsState.status}
              error={artifactsState.error}
              onRetry={() => void artifactsState.retry()}
              onClose={() => window.hi0Native?.fusion?.hidePanel()}
              onOpenArtifact={openArtifactWindow}
            />
          </Suspense>
        ) : null}

        {activeTab === 'workshop' ? (
          <div className="hi0-fusion-workshop-grid" data-testid="fusion-workshop-grid">
            <ChromeButton className="hi0-fusion-workshop-card" onClick={openBrowserWindow}>
              <span className="hi0-fusion-workshop-card__title">
                <Globe size={16} aria-hidden="true" />
                <span>{t('fusion.panel.workshopBrowser')}</span>
              </span>
              <span className="hi0-fusion-workshop-card__desc">
                {t('fusion.panel.workshopBrowserDesc')}
              </span>
            </ChromeButton>

            <ChromeButton
              className="hi0-fusion-workshop-card"
              onClick={() => void openTerminalWindow()}
            >
              <span className="hi0-fusion-workshop-card__title">
                <Terminal size={16} aria-hidden="true" />
                <span>{t('fusion.panel.workshopTerminal')}</span>
              </span>
              <span className="hi0-fusion-workshop-card__desc">
                {t('fusion.panel.workshopTerminalDesc')}
              </span>
            </ChromeButton>

            <ChromeButton
              className="hi0-fusion-workshop-card"
              onClick={() => void handleOpenSpaceFinder()}
            >
              <span className="hi0-fusion-workshop-card__title">
                <FolderOpen size={16} aria-hidden="true" />
                <span>{t('fusion.panel.workshopFolder')}</span>
              </span>
              <span className="hi0-fusion-workshop-card__desc">
                {t('fusion.panel.workshopFolderDesc')}
              </span>
            </ChromeButton>

            <ChromeButton
              className="hi0-fusion-workshop-card"
              onClick={() => {
                if (window.hi0Native?.fusion) {
                  window.hi0Native.fusion.openClassicDesktop();
                  window.hi0Native.fusion.hidePanel();
                } else {
                  window.open('/', '_blank', 'noopener');
                }
              }}
            >
              <span className="hi0-fusion-workshop-card__title">
                <Monitor size={16} aria-hidden="true" />
                <span>{t('fusion.panel.workshopClassic')}</span>
              </span>
              <span className="hi0-fusion-workshop-card__desc">
                {t('fusion.panel.workshopClassicDesc')}
              </span>
            </ChromeButton>
          </div>
        ) : null}

        {activeTab === 'settings' ? (
          <Suspense fallback={null}>
            <LazySettingsModal
              open
              onOpenChange={(open) => {
                if (!open) setActiveTab('chat');
              }}
              theme={docTheme}
              themePreference={themePref}
              onThemeChange={applyTheme}
              onThemePreferenceChange={(pref) => {
                setThemePref(pref);
                try {
                  window.localStorage.setItem('hi0.theme', pref);
                } catch {
                  // Ignore storage error
                }
                window.hi0Native?.setTheme?.(pref);
              }}
              customWallpaperUrl={null}
              uploadingWallpaper={false}
              onUploadWallpaper={() => undefined}
              onRemoveCustomWallpaper={() => undefined}
              vmLifecycleState={hubStatus.vmLifecycleState}
              resetting={false}
              onResetVm={() => void hubMutate('/api/vm/reset', { method: 'POST', json: {} })}
              workspaceDir={hubStatus.workspaceDir}
              onOpenSpaceFinder={() => void handleOpenSpaceFinder()}
            />
          </Suspense>
        ) : null}
      </div>
    </div>
  );
}
