import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RuntimeBootstrapSnapshot } from '../src/onboarding/bootstrap-start';
import { requestBootstrapStart } from '../src/onboarding/bootstrap-start';

// Stub static CSS/SVG/raw imports so TSX components can be imported cleanly in Node tests.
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

function makeBootstrapSnapshot(
  overrides: Partial<RuntimeBootstrapSnapshot> = {},
): RuntimeBootstrapSnapshot {
  return {
    phase: 'ready',
    image: 'hi0-computer:latest',
    ready: true,
    hostPlatform: 'linux',
    hostArch: 'x64',
    runtimeEngine: 'docker',
    runtimeImageFormat: 'oci',
    guestArch: 'amd64',
    needsReboot: false,
    containerCliInstalled: true,
    imagePresent: true,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 100,
    speedBps: 0,
    etaSec: null,
    sourceUrl: null,
    containerDownloadUrl: 'https://docs.docker.com/engine/install/',
    error: null,
    errorCode: null,
    canRetry: true,
    installedImageVersion: '1.3.0',
    installedImageSha256: 'a'.repeat(64),
    backgroundUpdateStatus: 'staged',
    stagedUpdateReady: true,
    stagedUpdateVersion: '1.4.0',
    stagedUpdateSha256: 'b'.repeat(64),
    updatedAt: 0,
    ...overrides,
  };
}

test('SettingsModal displays staged runtime update banner when stagedUpdateReady is true and hides it when false', async () => {
  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const { I18nProvider, loadI18nNamespace } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  await loadI18nNamespace('settings', 'en');

  const renderModal = (initialBootstrapSnapshot: RuntimeBootstrapSnapshot) =>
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
            theme: 'light',
            onThemeChange: () => undefined,
            customWallpaperUrl: null,
            uploadingWallpaper: false,
            onUploadWallpaper: () => undefined,
            onRemoveCustomWallpaper: () => undefined,
            resetting: false,
            onResetVm: () => undefined,
            initialBootstrapSnapshot,
          }),
        ),
      ),
    );

  const htmlWithStaged = renderModal(makeBootstrapSnapshot());
  assert.match(htmlWithStaged, /data-testid="staged-runtime-update-banner"/);
  assert.match(htmlWithStaged, /data-background-update-status="staged"/);
  assert.match(htmlWithStaged, /Runtime Update Ready/);
  assert.match(htmlWithStaged, /v1\.4\.0/);
  assert.match(htmlWithStaged, /Restart Runtime/);

  const htmlWithoutStaged = renderModal(
    makeBootstrapSnapshot({
      backgroundUpdateStatus: 'up_to_date',
      stagedUpdateReady: false,
      stagedUpdateVersion: null,
      stagedUpdateSha256: null,
    }),
  );
  assert.doesNotMatch(htmlWithoutStaged, /data-testid="staged-runtime-update-banner"/);
  assert.doesNotMatch(htmlWithoutStaged, /Restart Runtime/);
});

test('requestBootstrapStart triggers POST /api/system/bootstrap/start with forceRetry to apply a staged runtime update', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const res = await requestBootstrapStart(
    async (input, init) => {
      calls.push({
        url: input,
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return {
        ok: true,
        json: async () => ({
          ok: true,
          bootstrap: makeBootstrapSnapshot({
            phase: 'importing',
            ready: false,
            stagedUpdateReady: false,
            stagedUpdateVersion: null,
            backgroundUpdateStatus: 'idle',
          }),
        }),
      };
    },
    'Failed to restart runtime',
  );

  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, '/api/system/bootstrap/start');
  assert.equal(calls[0]?.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { forceRetry: true });
  if (res.ok) {
    assert.equal(res.bootstrap?.phase, 'importing');
    assert.equal(res.bootstrap?.stagedUpdateReady, false);
  }
});
