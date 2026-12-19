import {
  AppWindow,
  Clock,
  Cpu,
  ExternalLink,
  FolderOutput,
  Globe,
  Image as ImageIcon,
  Settings,
  Terminal,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import type { DesktopWidgetItem, DesktopWidgetSlot } from './useDesktopCustomization';

export interface DesktopWidgetLayerProps {
  widgets: readonly DesktopWidgetItem[];
  waylandReady: boolean;
  openWindowCount: number;
  outputsCount: number;
  onRemoveWidget: (id: string) => void;
  onLaunchBrowser: () => void;
  onLaunchTerminal: () => void;
  onOpenOutputs: () => void;
  onOpenWallpapers: () => void;
  onOpenSettings: () => void;
  onOpenAllApps: () => void;
  onLaunchAppById: (appId: string) => void;
  onOpenUrl: (url: string) => void;
}

const SLOTS: readonly DesktopWidgetSlot[] = [
  'top-left',
  'middle-left',
  'bottom-left',
  'top-right',
  'middle-right',
  'bottom-right',
];

function buildSandboxedHtmlDoc(rawHtml: string, isDarkTone: boolean): string {
  const fg = isDarkTone ? '#eaf0f7' : '#111318';
  const muted = isDarkTone ? '#92a2b4' : '#525866';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: transparent;
      color: ${fg};
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif;
      font-size: 12.5px;
      line-height: 1.5;
      overflow: hidden;
    }
    .muted { color: ${muted}; }
  </style></head><body>${rawHtml}</body></html>`;
}

export function DesktopWidgetLayer({
  widgets,
  waylandReady,
  openWindowCount,
  outputsCount,
  onRemoveWidget,
  onLaunchBrowser,
  onLaunchTerminal,
  onOpenOutputs,
  onOpenWallpapers,
  onOpenSettings,
  onOpenAllApps,
  onLaunchAppById,
  onOpenUrl,
}: DesktopWidgetLayerProps) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(() => new Date());

  const hasClock = useMemo(() => widgets.some((w) => w.kind === 'clock-card'), [widgets]);

  useEffect(() => {
    if (!hasClock) return;
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, [hasClock]);

  // Day 0: Pure clean desktop — zero DOM nodes when no widgets exist!
  if (widgets.length === 0) {
    return null;
  }

  const bySlot = new Map<DesktopWidgetSlot, DesktopWidgetItem[]>();
  for (const slot of SLOTS) {
    bySlot.set(slot, []);
  }
  for (const w of widgets) {
    const slot = SLOTS.includes(w.slot) ? w.slot : 'top-left';
    bySlot.get(slot)!.push(w);
  }

  const triggerQuickAction = (rawId: string) => {
    const key = rawId.trim().toLowerCase();
    if (key === 'chromium' || key === 'browser' || key === 'web') {
      onLaunchBrowser();
    } else if (key === 'foot' || key === 'terminal' || key === 'term' || key === 'shell') {
      onLaunchTerminal();
    } else if (key === 'outputs' || key === 'files' || key === 'out') {
      onOpenOutputs();
    } else if (key === 'wallpapers' || key === 'walls' || key === 'wallpaper') {
      onOpenWallpapers();
    } else if (key === 'settings' || key === 'preferences') {
      onOpenSettings();
    } else if (key === 'apps' || key === 'launchpad') {
      onOpenAllApps();
    } else {
      onLaunchAppById(rawId);
    }
  };

  const quickActionMeta = (rawId: string) => {
    const key = rawId.trim().toLowerCase();
    if (key === 'chromium' || key === 'browser' || key === 'web') {
      return { icon: <Globe size={14} aria-hidden="true" />, label: t('managed.widgets.browser') };
    }
    if (key === 'foot' || key === 'terminal' || key === 'term' || key === 'shell') {
      return { icon: <Terminal size={14} aria-hidden="true" />, label: t('managed.widgets.terminal') };
    }
    if (key === 'outputs' || key === 'files' || key === 'out') {
      return {
        icon: <FolderOutput size={14} aria-hidden="true" />,
        label: t('managed.sidebar.tabOutputs'),
      };
    }
    if (key === 'wallpapers' || key === 'walls' || key === 'wallpaper') {
      return {
        icon: <ImageIcon size={14} aria-hidden="true" />,
        label: t('managed.widgets.wallpapers'),
      };
    }
    if (key === 'settings' || key === 'preferences') {
      return { icon: <Settings size={14} aria-hidden="true" />, label: t('catalog.app.settings') };
    }
    return { icon: <AppWindow size={14} aria-hidden="true" />, label: rawId };
  };

  const renderWidgetBody = (w: DesktopWidgetItem) => {
    const systemDark =
      typeof document !== 'undefined' &&
      document.documentElement.getAttribute('data-theme') === 'dark';
    const isDarkTone = w.tone === 'dark' || (w.tone === 'auto' && systemDark);

    switch (w.kind) {
      case 'system-stats': {
        const winPct = Math.min(100, Math.max(12, openWindowCount * 22 + (waylandReady ? 18 : 6)));
        const outPct = Math.min(100, Math.max(8, outputsCount * 14));
        return (
          <div className="hi0-dwidget__stats">
            <div className="hi0-dwidget__stat-head">
              <Cpu size={14} aria-hidden="true" />
              <span className="hi0-dwidget__stat-os">
                {w.title || 'Hi0 Linux · Wayland'}
              </span>
              <span
                className="hi0-dwidget__stat-pill"
                data-online={waylandReady}
              >
                {waylandReady ? '120 FPS' : 'Standby'}
              </span>
            </div>
            {w.subtitle ? <p className="hi0-dwidget__subtitle">{w.subtitle}</p> : null}
            <div className="hi0-dwidget__bars">
              <div className="hi0-dwidget__bar-row">
                <span>{t('managed.widgets.windows')}</span>
                <span className="tabular-nums">{openWindowCount}</span>
              </div>
              <div className="hi0-dwidget__bar-track">
                <div className="hi0-dwidget__bar-fill" style={{ width: `${winPct}%` }} />
              </div>
              <div className="hi0-dwidget__bar-row">
                <span>{t('managed.sidebar.tabOutputs')}</span>
                <span className="tabular-nums">{outputsCount}</span>
              </div>
              <div className="hi0-dwidget__bar-track">
                <div className="hi0-dwidget__bar-fill" style={{ width: `${outPct}%` }} />
              </div>
            </div>
          </div>
        );
      }

      case 'quick-apps': {
        const appIds =
          w.apps && w.apps.length > 0
            ? w.apps
            : ['chromium', 'foot', 'outputs', 'wallpapers', 'settings'];
        return (
          <div className="hi0-dwidget__apps">
            {w.title ? <div className="hi0-dwidget__title">{w.title}</div> : null}
            <div className="hi0-dwidget__app-list">
              {appIds.map((appId) => {
                const meta = quickActionMeta(appId);
                return (
                  <button
                    key={appId}
                    type="button"
                    className="hi0-dwidget__app-btn"
                    onClick={() => triggerQuickAction(appId)}
                  >
                    <span className="hi0-dwidget__app-icon">{meta.icon}</span>
                    <span className="hi0-dwidget__app-label">{meta.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      }

      case 'feed-card': {
        const list = w.items ?? [];
        return (
          <div className="hi0-dwidget__feed">
            <div className="hi0-dwidget__head-row">
              <strong className="hi0-dwidget__title">{w.title || 'Live Feed'}</strong>
              {w.badge ? <span className="hi0-dwidget__badge">{w.badge}</span> : null}
            </div>
            {w.subtitle ? <p className="hi0-dwidget__subtitle">{w.subtitle}</p> : null}
            {list.length > 0 ? (
              <ul className="hi0-dwidget__feed-list">
                {list.map((item, idx) => (
                  <li key={`${idx}-${item.label}`} className="hi0-dwidget__feed-item">
                    {item.url ? (
                      <button
                        type="button"
                        className="hi0-dwidget__feed-link"
                        data-highlight={item.highlight || undefined}
                        onClick={() => onOpenUrl(item.url!)}
                      >
                        <span className="hi0-dwidget__feed-label">{item.label}</span>
                        <span className="hi0-dwidget__feed-meta">
                          {item.meta ? <span className="tabular-nums">{item.meta}</span> : null}
                          <ExternalLink size={11} aria-hidden="true" />
                        </span>
                      </button>
                    ) : (
                      <div
                        className="hi0-dwidget__feed-static"
                        data-highlight={item.highlight || undefined}
                      >
                        <span className="hi0-dwidget__feed-label">{item.label}</span>
                        {item.meta ? (
                          <span className="hi0-dwidget__feed-meta tabular-nums">{item.meta}</span>
                        ) : null}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      }

      case 'clock-card': {
        const timeStr = now.toLocaleTimeString(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
        const dateStr = now.toLocaleDateString(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        });
        return (
          <div className="hi0-dwidget__clock">
            <div className="hi0-dwidget__clock-time tabular-nums">{timeStr}</div>
            <div className="hi0-dwidget__clock-date">
              <Clock size={12} aria-hidden="true" />
              <span>{w.title || dateStr}</span>
            </div>
            {w.subtitle ? <p className="hi0-dwidget__subtitle">{w.subtitle}</p> : null}
          </div>
        );
      }

      case 'custom-html': {
        return (
          <div className="hi0-dwidget__custom">
            {w.title ? <div className="hi0-dwidget__title">{w.title}</div> : null}
            <iframe
              title={w.title || w.id}
              sandbox=""
              className="hi0-dwidget__iframe"
              style={{ height: w.height ?? 140 }}
              srcDoc={buildSandboxedHtmlDoc(w.html || '', isDarkTone)}
            />
          </div>
        );
      }
    }
  };

  return (
    <div className="hi0-dwidget-layer" aria-label={t('managed.widgets.layerAria')}>
      {SLOTS.map((slot) => {
        const list = bySlot.get(slot) ?? [];
        if (list.length === 0) return null;
        return (
          <div key={slot} className={`hi0-dwidget-slot hi0-dwidget-slot--${slot}`}>
            {list.map((w) => (
              <section
                key={w.id}
                className="hi0-dwidget"
                data-kind={w.kind}
                data-tone={w.tone}
                style={{
                  width: w.width ? `${w.width}px` : undefined,
                  transform:
                    w.offsetX || w.offsetY
                      ? `translate3d(${w.offsetX ?? 0}px, ${w.offsetY ?? 0}px, 0)`
                      : undefined,
                }}
              >
                <button
                  type="button"
                  className="hi0-dwidget__remove"
                  onClick={() => onRemoveWidget(w.id)}
                  aria-label={t('managed.widgets.removeAria')}
                  title={t('managed.widgets.removeAria')}
                >
                  <X size={12} aria-hidden="true" />
                </button>
                {renderWidgetBody(w)}
              </section>
            ))}
          </div>
        );
      })}
    </div>
  );
}
