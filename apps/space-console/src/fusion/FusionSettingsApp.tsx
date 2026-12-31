import './fusion-shell.css';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { loadI18nNamespace, useI18n } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import { useDocumentTheme } from '../lib/use-document-theme';
import { openInFinder } from '../settings/space-types';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';

const LazySettingsModal = lazy(() =>
  Promise.all([
    import('../settings/SettingsModal'),
    loadI18nNamespace('settings'),
  ]).then(([m]) => ({ default: m.SettingsModal })),
);

/**
 * Dedicated Native macOS/Windows Settings Window (`/?fusion=settings`).
 * Promotes the real `SettingsModal` to 100% edge-to-edge full-bleed inside its own
 * native `✦ Hi0 设置` OS window — zero floating SystemWindow offset, zero duplicate titlebars!
 */
export function FusionSettingsApp() {
  const { t } = useI18n();
  const docTheme = useDocumentTheme();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();

  const [themePref, setThemePref] = useState<'light' | 'dark' | 'system'>(() => {
    try {
      const saved = window.localStorage.getItem('hi0.theme');
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // Ignore storage errors
    }
    return 'system';
  });

  useEffect(() => {
    document.title = `✦ Hi0 ${t('fusion.settings.title')}`;
  }, [t]);

  const applyTheme = useCallback((next: 'light' | 'dark') => {
    document.documentElement.dataset.theme = next;
    document.documentElement.dataset.hi0Theme = next;
    document.documentElement.style.colorScheme = next;
    window.hi0Native?.setTheme?.(next);
  }, []);

  const handleOpenSpaceFinder = useCallback(async () => {
    const opened = await openInFinder();
    if (!opened) {
      window.hi0Native?.openLogsFolder?.();
    }
  }, []);

  return (
    <div className="hi0-fusion-settings-host" data-testid="fusion-settings-window">
      <Suspense fallback={null}>
        <LazySettingsModal
          open
          onOpenChange={(open) => {
            if (!open) {
              window.hi0Native?.fusion?.closeOrHideWindow('settings');
            }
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
    </div>
  );
}
