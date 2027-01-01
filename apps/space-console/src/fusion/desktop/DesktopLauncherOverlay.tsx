import { ArrowRight, ArrowRightCircle, Power, RotateCw, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { GuestAppInfo } from '../../app-catalog';
import { useI18n } from '../../i18n';
import { ChromeButton, Input } from '../../ui';

export interface DesktopLauncherOverlayProps {
  open: boolean;
  apps: readonly GuestAppInfo[];
  isHumanControl: boolean;
  onClose: () => void;
  onOpenFiles: () => void;
  onLaunchApp: (appId: string) => void;
  onToggleControl: () => void;
  onReloadDesktop: () => void;
  onCollapseWindow: () => void;
}

interface LauncherRowItem {
  id: string;
  label: string;
  builtinFiles?: boolean;
}

/**
 * Layer 4 Overlay: Bottom-left narrow 2-column application launcher modeled after Gruvbox Forest.
 * Left vertical strip hosts 3 colored ring action buttons; right column lists installed apps
 * above a slim accent-bordered `Search...` filter input.
 */
export function DesktopLauncherOverlay({
  open,
  apps,
  isHumanControl,
  onClose,
  onOpenFiles,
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
    const rows: LauncherRowItem[] = [
      { id: 'files', label: t('fusion.computer.filesWindowTitle'), builtinFiles: true },
    ];
    const seen = new Set<string>(['files']);
    const installedGui = apps
      .filter((a) => a.installed && a.kind !== 'cli')
      .sort((a, b) => (a.title || a.id).localeCompare(b.title || b.id));

    for (const app of installedGui) {
      if (seen.has(app.id)) continue;
      seen.add(app.id);
      rows.push({ id: app.id, label: app.title || app.id });
    }

    // Ensure core apps appear even before full app catalog sync completes
    for (const fallback of [
      { id: 'chromium', label: t('fusion.computer.appBrowser') },
      { id: 'foot', label: t('fusion.computer.appTerminal') },
    ]) {
      if (!seen.has(fallback.id)) {
        seen.add(fallback.id);
        rows.push(fallback);
      }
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
      <section
        className="hi0-desk-launcher"
        aria-label={t('fusion.computer.launcherAria')}
      >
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
                    if (item.builtinFiles) {
                      onOpenFiles();
                    } else {
                      onLaunchApp(item.id);
                    }
                    onClose();
                  }}
                >
                  <span className="hi0-desk-launcher__row-label">{item.label}</span>
                  <ArrowRight size={12} className="hi0-desk-launcher__row-arrow" aria-hidden="true" />
                </ChromeButton>
              ))
            )}
          </div>

          <div className="hi0-desk-launcher__search">
            <Search size={13} className="hi0-desk-launcher__search-icon" aria-hidden="true" />
            <Input
              ref={inputRef}
              label={t('fusion.computer.launcherSearchPlaceholder')}
              hideLabel
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              placeholder={t('fusion.computer.launcherSearchPlaceholder')}
              className="hi0-desk-launcher__search-input"
              data-testid="desktop-launcher-search"
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && items.length > 0) {
                  const first = items[0]!;
                  if (first.builtinFiles) onOpenFiles();
                  else onLaunchApp(first.id);
                  onClose();
                }
              }}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
