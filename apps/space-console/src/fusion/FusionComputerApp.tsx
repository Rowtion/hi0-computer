import './fusion-shell.css';
import { Folder, Globe, Terminal } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { WindowEntry } from 'wland/client';
import { findMatchingWindows, resolveWindowAppBadge } from '../app-catalog';
import { useI18n } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { Button, ChromeButton } from '../ui';
import { useFusionControlEvents } from './useFusionControlEvents';

const LazyWlandStage = lazy(() =>
  import('../WlandStage').then((m) => ({ default: m.WlandStage })),
);

const COMPUTER_CLIENT_ID = 'fusion-computer-window';

const QUICK_LAUNCH_APPS = [
  { appId: 'chromium', labelKey: 'fusion.computer.appBrowser', icon: Globe },
  { appId: 'foot', labelKey: 'fusion.computer.appTerminal', icon: Terminal },
  { appId: 'thunar', labelKey: 'fusion.computer.appFiles', icon: Folder },
] as const;

function shallowEqualWindows(a: readonly WindowEntry[], b: readonly WindowEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.key !== y.key ||
      x.appId !== y.appId ||
      x.title !== y.title ||
      x.focused !== y.focused ||
      x.minimized !== y.minimized ||
      x.maximized !== y.maximized ||
      x.fullscreen !== y.fullscreen
    ) {
      return false;
    }
  }
  return true;
}

function formatLocalClock(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Pure 16:10 "Zero's Computer" native window (`/?fusion=computer`).
 * Projects all live multi-window desktop apps solely through the real `WlandStage` (`wland.wasm`),
 * paired with a minimal top takeover bar and a 36px matte taskbar (zero fake desktop widgets,
 * zero parallel companion drawer, zero duplicate Spirit Orb, zero `backdrop-filter: blur`).
 */
export function FusionComputerApp() {
  const { t, locale } = useI18n();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();
  const control = useFusionControlEvents({ clientId: COMPUTER_CLIENT_ID });
  const [windows, setWindows] = useState<readonly WindowEntry[]>([]);
  const [clockText, setClockText] = useState<string>(() => formatLocalClock());

  const aiActive = control.controlState === 'AGENT_CONTROL' && Boolean(control.agentActivity);
  const isHumanControl = control.controlState !== 'AGENT_CONTROL';

  useEffect(() => {
    const title = t('fusion.computer.title');
    document.title = title;
    window.hi0Native?.fusion?.updateWindowState({
      windowId: 'computer',
      title,
      activeAiControl: aiActive,
    });
  }, [aiActive, t]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setClockText(formatLocalClock());
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const handleWindowsChange = useCallback((next: WindowEntry[]) => {
    setWindows((prev) => (shallowEqualWindows(prev, next) ? prev : [...next]));
  }, []);

  const handleTakeover = useCallback(async () => {
    if (control.controlState !== 'AGENT_CONTROL') return;
    await hubMutate('/api/control/takeover', {
      method: 'POST',
      json: { clientId: COMPUTER_CLIENT_ID, locked: true },
    });
  }, [control.controlState]);

  const handleHandback = useCallback(async () => {
    await hubMutate('/api/control/handback', {
      method: 'POST',
      json: { clientId: COMPUTER_CLIENT_ID },
    });
  }, []);

  const handleQuickLaunch = useCallback(
    async (appId: string) => {
      const existing = findMatchingWindows(windows, appId);
      if (existing.length > 0) {
        const target = existing.find((w) => !w.minimized) ?? existing[0];
        target.setVisible(true);
        if (target.minimized) target.restore();
        target.raise();
        return;
      }
      await hubMutate('/api/apps/launch', {
        method: 'POST',
        json: { appId, app: appId },
      });
    },
    [windows],
  );

  const handleWindowCapsuleClick = useCallback((win: WindowEntry) => {
    if (win.minimized) {
      win.setVisible(true);
      win.restore();
      win.raise();
      return;
    }
    if (win.focused) {
      win.minimize();
      return;
    }
    win.setVisible(true);
    win.raise();
  }, []);

  return (
    <div
      className="hi0-fusion-native-win hi0-fusion-computer"
      data-ai-active={aiActive ? 'true' : 'false'}
      data-testid="fusion-computer-window"
    >
      <header className="hi0-fusion-computer-bar" data-testid="fusion-computer-topbar">
        <div className="hi0-fusion-computer-bar__status">
          <span
            className="hi0-fusion-control-pill"
            data-human={isHumanControl ? 'true' : 'false'}
            data-testid="fusion-computer-control-pill"
          >
            {isHumanControl ? t('fusion.computer.humanControl') : t('fusion.computer.aiControl')}
          </span>
          {!isHumanControl && control.agentActivity ? (
            <span className="hi0-fusion-computer-bar__activity">{control.agentActivity}</span>
          ) : null}
        </div>
        <div className="hi0-fusion-computer-bar__actions">
          {isHumanControl ? (
            <Button
              size="sm"
              variant="primary"
              data-testid="fusion-computer-handback-btn"
              onClick={() => void handleHandback()}
            >
              {t('fusion.computer.handback')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              data-testid="fusion-computer-takeover-btn"
              onClick={() => void handleTakeover()}
            >
              {t('fusion.computer.takeOver')}
            </Button>
          )}
        </div>
      </header>

      <div
        className="hi0-fusion-native-stage hi0-fusion-computer-stage"
        onPointerDownCapture={() => {
          if (control.controlState === 'AGENT_CONTROL') {
            void handleTakeover();
          }
        }}
      >
        <Suspense fallback={null}>
          <LazyWlandStage
            waylandReady={hubStatus.waylandReady}
            vmLifecycleState={hubStatus.vmLifecycleState}
            controlState={control.controlState}
            clientId={COMPUTER_CLIENT_ID}
            apps={hubStatus.apps}
            subscribedSurfaces={undefined}
            passivePreview={false}
            onWindowsChange={handleWindowsChange}
          />
        </Suspense>
      </div>

      <footer
        className="hi0-fusion-computer-taskbar"
        aria-label={t('fusion.computer.taskbarAria')}
        data-testid="fusion-computer-taskbar"
      >
        <div
          className="hi0-fusion-computer-taskbar__apps"
          role="group"
          aria-label={t('fusion.computer.quickAppsAria')}
        >
          {QUICK_LAUNCH_APPS.map(({ appId, labelKey, icon: Icon }) => {
            const matched = findMatchingWindows(windows, appId);
            const isOpen = matched.length > 0;
            const isFocused = matched.some((w) => w.focused && !w.minimized);
            const label = t(labelKey);
            return (
              <ChromeButton
                key={appId}
                className="hi0-fusion-computer-taskbar__app"
                data-open={isOpen ? 'true' : 'false'}
                data-focused={isFocused ? 'true' : 'false'}
                data-testid={`fusion-computer-launch-${appId}`}
                title={label}
                onClick={() => void handleQuickLaunch(appId)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </ChromeButton>
            );
          })}
        </div>

        <div
          className="hi0-fusion-computer-taskbar__windows"
          role="group"
          aria-label={t('fusion.computer.windowListAria')}
        >
          {windows.map((win) => {
            const badge = resolveWindowAppBadge(win.appId, hubStatus.apps, win.title, locale);
            const winLabel = win.title.trim() || badge.label;
            const isFocused = win.focused && !win.minimized;
            return (
              <ChromeButton
                key={win.key}
                className="hi0-fusion-computer-taskbar__win"
                data-focused={isFocused ? 'true' : 'false'}
                data-minimized={win.minimized ? 'true' : 'false'}
                title={winLabel}
                onClick={() => handleWindowCapsuleClick(win)}
              >
                <span className="hi0-fusion-computer-taskbar__dot" aria-hidden="true" />
                <span className="hi0-fusion-computer-taskbar__win-title">{winLabel}</span>
              </ChromeButton>
            );
          })}
        </div>

        <time
          className="hi0-fusion-computer-taskbar__clock"
          aria-label={t('fusion.computer.clockAria')}
          data-testid="fusion-computer-clock"
        >
          {clockText}
        </time>
      </footer>
    </div>
  );
}
