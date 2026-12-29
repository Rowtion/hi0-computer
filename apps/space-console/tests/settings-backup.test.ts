import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isSettingsRouteId, SETTINGS_ROUTES } from '@hi0/protocol';

const stubLoaderSource = `
export async function load(url, context, nextLoad) {
  if (url.endsWith('.css')) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  if (url.endsWith('.svg') || url.includes('?raw')) {
    return { format: 'module', shortCircuit: true, source: 'export default "";' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(stubLoaderSource)}`);

test('SettingsModal registers general/backup route, renders Data & Backup row, backup view, and pre-uninstall shortcut', async () => {
  assert.ok(SETTINGS_ROUTES.includes('general/backup'));
  assert.equal(isSettingsRouteId('general/backup'), true);

  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const { I18nProvider, loadI18nNamespace } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  await loadI18nNamespace('settings', 'en');

  const renderAtRoute = (route?: 'general' | 'general/backup' | 'general/maintenance') =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(SettingsModal, {
            open: true,
            onOpenChange: () => undefined,
            requestedRoute: route ? { route, seq: 1 } : null,
            theme: 'light',
            onThemeChange: () => undefined,
            customWallpaperUrl: null,
            uploadingWallpaper: false,
            onUploadWallpaper: () => undefined,
            onRemoveCustomWallpaper: () => undefined,
            resetting: false,
            onResetVm: () => undefined,
          }),
        ),
      ),
    );

  // 1. Main System section shows Data & Backup drill-in row
  const generalHtml = renderAtRoute('general');
  assert.match(generalHtml, /data-route-link="general\/backup"/);
  assert.match(generalHtml, /Data &amp; Backup/);

  // 2. Data & Backup view renders Export Workspace and Restore From Archive cards with security note
  const backupHtml = renderAtRoute('general/backup');
  assert.match(backupHtml, /data-section="general-backup"/);
  assert.match(backupHtml, /Create local backup/);
  assert.match(backupHtml, /Export backup/);
  assert.match(backupHtml, /Raw API keys and OAuth tokens are excluded for security/);
  assert.match(backupHtml, /Restore From Archive/);
  assert.match(backupHtml, /Choose backup/);

  // 3. Reset & Maintenance view renders pre-uninstall backup shortcut before Uninstall
  const maintenanceHtml = renderAtRoute('general/maintenance');
  assert.match(maintenanceHtml, /data-testid="pre-uninstall-backup-shortcut"/);
  assert.match(maintenanceHtml, /data-action="pre-uninstall-backup"/);
  assert.match(maintenanceHtml, /Back up your workspace before removing app data/);
  assert.match(maintenanceHtml, /Open Data &amp; Backup/);
});
