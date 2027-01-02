import {
  AppWindow,
  ArrowRightCircle,
  Folder,
  Globe,
  Power,
  RotateCw,
  Search,
  Terminal,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isDesktopGuiApp, type GuestAppInfo } from '../../app-catalog';
import { useI18n } from '../../i18n';
import { appendViewerTokenToUrl } from '../../lib/hub-auth';
import { ChromeButton, ChromeInput } from '../../ui';

export interface DesktopLauncherOverlayProps {
  open: boolean;
  apps: readonly GuestAppInfo[];
  iconRevision: number;
  waylandReady: boolean;
  isHumanControl: boolean;
  onClose: () => void;
  onLaunchApp: (appId: string) => void;
  onToggleControl: () => void;
  onReloadDesktop: () => void;
  onCollapseWindow: () => void;
}

interface LauncherRowItem {
  id: string;
  label: string;
}

function canonicalizeLauncherAppId(rawId: string): string {
  const clean = rawId.trim().toLowerCase().replace(/\.desktop$/, '');
  if (clean === 'chromium-browser') return 'chromium';
  if (clean === 'org.codeberg.dnkl.foot' || clean === 'org-codeberg-dnkl-foot') return 'foot';
  if (
    clean === 'files' ||
    clean === 'thunar' ||
    clean === 'org.xfce.thunar' ||
    clean === 'org-xfce-thunar'
  ) {
    return 'thunar';
  }
  return rawId.trim();
}

function LauncherAppGlyph({
  appId,
  iconRevision,
  waylandReady,
}: {
  appId: string;
  iconRevision: number;
  waylandReady: boolean;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [appId, iconRevision, waylandReady]);

  const src = appendViewerTokenToUrl(
    `/api/desktop/icon/${encodeURIComponent(appId)}?v=${iconRevision}`,
  );
  const key = `${appId}:${iconRevision}:${waylandReady ? '1' : '0'}`;

  if (!imgFailed) {
    return (
      <img
        key={key}
        className="hi0-desk-launcher__row-icon"
        src={src}
        alt=""
        aria-hidden="true"
        width={20}
        height={20}
        draggable={false}
        onError={() => setImgFailed(true)}
      />
    );
  }

  const tone =
    appId === 'chromium'
      ? 'browser'
      : appId === 'foot'
        ? 'terminal'
        : appId === 'thunar'
          ? 'files'
          : 'generic';

  return (
    <span className="hi0-desk-launcher__row-icon-fallback" data-tone={tone} aria-hidden="true">
      {tone === 'browser' ? (
        <Globe size={13} />
      ) : tone === 'terminal' ? (
        <Terminal size={13} />
      ) : tone === 'files' ? (
        <Folder size={13} />
      ) : (
        <AppWindow size={13} />
      )}
    </span>
  );
}

/**
 * Layer 4 Overlay: Bottom-left narrow 2-column application launcher (`left: 10px`).
 * Left vertical strip hosts 3 colored ring action buttons; right column lists installed GUI apps
 * with real 20x20px Papirus-Dark SVG icons above a single-bordered native search filter input.
 */
export function DesktopLauncherOverlay({
  open,
  apps,
  iconRevision,
  waylandReady,
  isHumanControl,
  onClose,
  onLaunchApp,
  onToggleControl,
  onReloadDesktop,
  onCollapseWindow,
}: DesktopLauncherOverlayProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  const items = useMemo<LauncherRowItem[]>(() => {
    const coreDefaults: readonly LauncherRowItem[] = [
      { id: 'chromium', label: t('fusion.computer.appBrowser') },
      { id: 'foot', label: t('fusion.computer.appTerminal') },
      { id: 'thunar', label: t('fusion.computer.appFiles') },
    ];
    const rows: LauncherRowItem[] = [...coreDefaults];
    const seen = new Set<string>(coreDefaults.map((c) => c.id));

    const extraInstalledGui = apps
      .filter((a) => a.installed && isDesktopGuiApp(a))
      .map((a) => ({
        id: canonicalizeLauncherAppId(a.id),
        label: (a.title ?? '').trim() || a.id,
      }))
      .filter((a) => !seen.has(a.id.toLowerCase()))
      .sort((a, b) => a.label.localeCompare(b.label));

    for (const app of extraInstalledGui) {
      const lower = app.id.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      rows.push(app);
    }

    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (row) => row.label.toLowerCase().includes(q) || row.id.toLowerCase().includes(q),
    );
  }, [apps, query, t]);

  if (!open) return null;

  return (
    <div
      className="hi0-desk-launcher-backdrop"
      data-testid="desktop-launcher-overlay"
      onPointerDown={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <section className="hi0-desk-launcher" aria-label={t('fusion.computer.launcherAria')}>
        <div className="hi0-desk-launcher__rail">
          <ChromeButton
            className="hi0-desk-launcher__rail-btn"
            data-ring="1"
            title={
              isHumanControl ? t('fusion.computer.handback') : t('fusion.computer.takeOver')
            }
            aria-label={
              isHumanControl ? t('fusion.computer.handback') : t('fusion.computer.takeOver')
            }
            onClick={() => {
              onToggleControl();
              onClose();
            }}
          >
            <ArrowRightCircle size={17} aria-hidden="true" />
          </ChromeButton>
          <ChromeButton
            className="hi0-desk-launcher__rail-btn"
            data-ring="2"
            title={t('fusion.computer.reloadTheme')}
            aria-label={t('fusion.computer.reloadTheme')}
            onClick={() => {
              onReloadDesktop();
              onClose();
            }}
          >
            <RotateCw size={16} aria-hidden="true" />
          </ChromeButton>
          <ChromeButton
            className="hi0-desk-launcher__rail-btn"
            data-ring="3"
            title={t('fusion.computer.collapseWindow')}
            aria-label={t('fusion.computer.collapseWindow')}
            onClick={() => {
              onClose();
              onCollapseWindow();
            }}
          >
            <Power size={16} aria-hidden="true" />
          </ChromeButton>
        </div>

        <div className="hi0-desk-launcher__main">
          <div className="hi0-desk-launcher__list" role="menu">
            {items.length === 0 ? (
              <div className="hi0-desk-launcher__empty">
                {t('fusion.computer.launcherEmpty')}
              </div>
            ) : (
              items.map((item) => (
                <ChromeButton
                  key={item.id}
                  className="hi0-desk-launcher__row"
                  role="menuitem"
                  data-testid={`desktop-launcher-app-${item.id}`}
                  onClick={() => {
                    onLaunchApp(item.id);
                    onClose();
                  }}
                >
                  <LauncherAppGlyph
                    appId={item.id}
                    iconRevision={iconRevision}
                    waylandReady={waylandReady}
                  />
                  <span className="hi0-desk-launcher__row-label">{item.label}</span>
                </ChromeButton>
              ))
            )}
          </div>

          <div className="hi0-desk-launcher__search">
            <Search size={13} className="hi0-desk-launcher__search-icon" aria-hidden="true" />
            <ChromeInput
              ref={inputRef}
              type="text"
              aria-label={t('fusion.computer.launcherSearchPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              placeholder={t('fusion.computer.launcherSearchPlaceholder')}
              className="hi0-desk-launcher__search-input"
              data-testid="desktop-launcher-search"
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') {
                  if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
                  ev.preventDefault();
                  if (items.length > 0) {
                    onLaunchApp(items[0]!.id);
                    onClose();
                  }
                }
              }}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
