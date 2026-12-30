import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(__dirname, '../src');

test('SettingsModal network route renders Outbound Proxy hub-only traffic scope note', async () => {
  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const { I18nProvider, loadI18nNamespace } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  await loadI18nNamespace('settings', 'en');

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(SettingsModal, {
          open: true,
          onOpenChange: () => undefined,
          requestedRoute: { route: 'network', seq: 1 },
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

  assert.match(html, /data-section="network-proxy"/);
  assert.match(html, /data-testid="proxy-scope-note"/);
  assert.match(
    html,
    /Applies to Hi0 Hub outbound requests \(AI models, updates, and connectors\)\. Sandbox traffic uses Network Policy above\./,
  );
});

test('NetworkSettingsSection splits credentials with masked password input, dirty tracking, and Discard/Save controls', () => {
  const sectionSrc = readFileSync(join(SRC_DIR, 'settings/NetworkSettingsSection.tsx'), 'utf8');
  const modalSrc = readFileSync(join(SRC_DIR, 'settings/SettingsModal.tsx'), 'utf8');

  // Split auth row with masked password input and Keep/Replace/Clear controls
  assert.match(sectionSrc, /data-testid="proxy-auth-row"/);
  assert.match(sectionSrc, /type="password"/);
  assert.match(sectionSrc, /proxyAuthAction === 'keep'/);
  assert.match(sectionSrc, /proxyAuthAction === 'replace'/);
  assert.match(sectionSrc, /proxyAuthAction === 'clear'/);
  assert.match(sectionSrc, /proxyAuth:\s*buildProxyAuthPayload\(\)/);

  // Dirty-state tracking: Save disabled when clean, Discard shown when dirty, unsaved badge beside test status
  assert.match(sectionSrc, /disabled=\{savingProxy \|\| testingProxy \|\| !isProxyDirty\}/);
  assert.match(sectionSrc, /data-action="discard-proxy-draft"/);
  assert.match(sectionSrc, /data-testid="proxy-unsaved-badge"/);

  // SettingsModal guards close, Escape, and route navigation when Custom proxy changes are unsaved
  assert.match(modalSrc, /onClose=\{requestCloseSettings\}/);
  assert.match(modalSrc, /onProxyDirtyChange=\{setNetworkProxyDirty\}/);
  assert.match(modalSrc, /data-testid="proxy-unsaved-confirm-dialog"/);
  assert.match(modalSrc, /settings\.network\.proxyUnsavedConfirmStay/);
  assert.match(modalSrc, /settings\.network\.proxyUnsavedConfirmDiscard/);
  assert.match(modalSrc, /settings\.network\.proxyUnsavedConfirmSave/);
});
