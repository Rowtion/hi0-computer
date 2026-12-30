import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isSettingsRouteId, SETTINGS_ROUTES } from '@hi0/protocol';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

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

test('Button gates aria-disabled clicks via inert and styles non-loading soft-disabled state without dropping focusability', async () => {
  const { Button } = await import('../src/ui');

  const softDisabledHtml = renderToStaticMarkup(
    React.createElement(
      Button,
      {
        size: 'sm',
        variant: 'secondary',
        'aria-disabled': true,
        onClick: () => undefined,
      },
      'Choose other',
    ),
  );
  assert.match(softDisabledHtml, /aria-disabled="true"/);
  assert.match(softDisabledHtml, /tabindex="0"/);
  assert.doesNotMatch(softDisabledHtml, /aria-busy="true"/);
  assert.doesNotMatch(softDisabledHtml, /\sdisabled(?:=""|\s|>)/);

  const loadingHtml = renderToStaticMarkup(
    React.createElement(
      Button,
      {
        size: 'sm',
        variant: 'primary',
        loading: true,
        'aria-disabled': true,
        onClick: () => undefined,
      },
      'Exporting…',
    ),
  );
  assert.match(loadingHtml, /aria-busy="true"/);
  assert.match(loadingHtml, /aria-disabled="true"/);
  assert.match(loadingHtml, /tabindex="0"/);
  assert.doesNotMatch(loadingHtml, /\sdisabled(?:=""|\s|>)/);

  const buttonSrc = readFileSync(
    resolve(consoleRoot, 'src/components/arc/button/button.tsx'),
    'utf8',
  );
  assert.match(
    buttonSrc,
    /onClick=\{inert \? event => event\.preventDefault\(\) : onClick\}/,
    'Button must gate standard onClick using the inert flag so aria-disabled suppresses activation',
  );

  const buttonCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/button/button.module.css'),
    'utf8',
  );
  assert.match(
    buttonCss,
    /\.button:disabled,\s*\.button\[aria-disabled="true"\]:not\(\[aria-busy="true"\]\)/,
    'Soft-disabled non-loading buttons must share disabled cursor/opacity styling',
  );
  assert.match(
    buttonCss,
    /:is\(\.primary,\s*\.secondary,\s*\.danger,\s*\.chip\):is\(:disabled,\s*\[aria-disabled="true"\]:not\(\[aria-busy="true"\]\)\)/,
    'Soft-disabled M3 button variants must match native disabled styling',
  );
  assert.match(
    buttonCss,
    /\.ghost:is\(:disabled,\s*\[aria-disabled="true"\]:not\(\[aria-busy="true"\]\)\)/,
    'Soft-disabled ghost buttons must match native disabled styling',
  );
  assert.match(
    buttonCss,
    /\.button:active:not\(:disabled\):not\(\[aria-disabled="true"\]\)/,
    'aria-disabled buttons must not animate active press state',
  );
});

test('DataBackupSettingsSection preserves focus with aria-disabled, announces inspect start/success once, and omits duplicate inline live roles', async () => {
  const { DataBackupSettingsSection } = await import('../src/settings/DataBackupSettingsSection');
  const { I18nProvider, loadI18nNamespace, t } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  await loadI18nNamespace('settings', 'en');
  await loadI18nNamespace('settings', 'zh-Hans');

  const sectionHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(DataBackupSettingsSection, { active: true }),
      ),
    ),
  );

  // LiveAnnouncerProvider provides the single polite role="status" and assertive role="alert" regions
  assert.equal((sectionHtml.match(/role="status"/g) ?? []).length, 1);
  assert.equal((sectionHtml.match(/role="alert"/g) ?? []).length, 1);
  assert.match(sectionHtml, /data-action="export-workspace-backup"/);
  assert.match(sectionHtml, /data-action="choose-backup-archive"/);
  assert.doesNotMatch(sectionHtml, /\sdisabled(?:=""|\s|>)/);

  // Verify localized inspectReady strings interpolate cleanly in both locales
  const enReady = t(
    'settings.backup.inspectReady',
    { conversations: 3, memories: 12, connectors: 2, artifacts: 5 },
    'en',
  );
  assert.match(enReady, /3 conversations/);
  assert.match(enReady, /12 memories/);
  assert.match(enReady, /2 connector configs/);
  assert.match(enReady, /5 artifacts/);

  const zhReady = t(
    'settings.backup.inspectReady',
    { conversations: 3, memories: 12, connectors: 2, artifacts: 5 },
    'zh-Hans',
  );
  assert.match(zhReady, /3 条对话/);
  assert.match(zhReady, /12 条记忆/);
  assert.match(zhReady, /2 项连接器配置/);
  assert.match(zhReady, /5 个作品/);

  const backupSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/DataBackupSettingsSection.tsx'),
    'utf8',
  );

  // 1. No native disabled prop on backup action buttons (uses aria-disabled + loading instead)
  assert.doesNotMatch(
    backupSrc,
    /(?<![-\w])disabled=\{/,
    'DataBackupSettingsSection must use aria-disabled instead of native disabled on async buttons',
  );
  assert.match(
    backupSrc,
    /loading=\{exportStatus === 'exporting'\}[\s\S]{0,120}aria-disabled=\{exportStatus === 'exporting' \|\| restoring \|\| undefined\}[\s\S]{0,120}data-action="export-workspace-backup"/,
  );
  assert.match(
    backupSrc,
    /ref=\{filePickerButtonRef\}[\s\S]{0,120}loading=\{inspecting\}[\s\S]{0,120}aria-disabled=\{inspecting \|\| restoring \|\| undefined\}[\s\S]{0,140}data-action=\{selectedFile \? 'choose-other-backup' : 'choose-backup-archive'\}/,
  );
  assert.match(
    backupSrc,
    /loading=\{restoring\}[\s\S]{0,120}aria-disabled=\{restoring \|\| inspecting \|\| undefined\}[\s\S]{0,120}data-action="restore-workspace-backup"/,
  );

  // 2. Persistent picker button ref restores focus when file picker closes to document.body
  assert.match(backupSrc, /filePickerButtonRef\.current\?\.focus\(\)/);
  assert.match(backupSrc, /inspectSeqRef/);

  // 3. Single-channel useLiveAnnouncer for inspect start and inspect ready
  assert.match(
    backupSrc,
    /announce\(t\('settings\.backup\.inspecting'\),\s*\{\s*politeness:\s*'polite'\s*\}\)/,
  );
  assert.match(
    backupSrc,
    /announce\(\s*t\('settings\.backup\.inspectReady'/,
  );

  // 4. Zero duplicate inline role="alert" or role="status" attributes on inline callouts
  assert.doesNotMatch(
    backupSrc,
    /\brole="(?:alert|status)"/,
    'DataBackupSettingsSection must not duplicate LiveAnnouncerProvider with inline role="alert" or role="status"',
  );
});

