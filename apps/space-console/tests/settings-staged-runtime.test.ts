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
    ready: true,
    hostPlatform: 'linux',
    runtimeEngine: 'docker',
    needsReboot: false,
    containerCliInstalled: true,
    imagePresent: true,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 100,
    speedBps: 0,
    error: null,
    errorCode: null,
    installedImageVersion: '1.3.0',
    installedImageSha256: 'a'.repeat(64),
    backgroundUpdateStatus: 'staged',
    stagedUpdateReady: true,
    stagedUpdateVersion: '1.4.0',
    stagedUpdateSha256: 'b'.repeat(64),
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

test('DesktopToastLayer renders dismissible staged runtime update pill and restarting state', async () => {
  const { DesktopToastLayer } = await import('../src/agent-island/DesktopToastLayer');
  const { I18nProvider } = await import('../src/i18n');

  const htmlReady = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(DesktopToastLayer, {
        toasts: [],
        topBarOffset: 'island',
        stagedRuntimeUpdate: {
          version: '0.4.1',
          restarting: false,
          onRestart: () => undefined,
          onDismiss: () => undefined,
        },
      }),
    ),
  );
  assert.match(htmlReady, /data-offset="island"/);
  assert.match(htmlReady, /data-testid="desktop-staged-runtime-pill"/);
  assert.match(htmlReady, /Runtime Update Ready/);
  assert.match(htmlReady, /v0\.4\.1/);
  assert.match(htmlReady, /Restart Runtime/);
  assert.match(htmlReady, /Later/);

  const htmlRestarting = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(DesktopToastLayer, {
        toasts: [],
        topBarOffset: 'handoff',
        stagedRuntimeUpdate: {
          version: '0.4.1',
          restarting: true,
          onRestart: () => undefined,
          onDismiss: () => undefined,
        },
      }),
    ),
  );
  assert.match(htmlRestarting, /data-offset="handoff"/);
  assert.match(htmlRestarting, /data-restarting="true"/);
  assert.match(htmlRestarting, /Applying staged runtime update/);
  assert.match(htmlRestarting, /Restarting Runtime/);

  const htmlHidden = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(DesktopToastLayer, {
        toasts: [],
        stagedRuntimeUpdate: null,
      }),
    ),
  );
  assert.doesNotMatch(htmlHidden, /data-testid="desktop-staged-runtime-pill"/);
});

test('staged runtime update helpers persist session dismissal per version and unify update badge counts', async () => {
  const {
    computeUpdateBadgeSummary,
    getStagedUpdateVersionToken,
    readDismissedStagedUpdateToken,
    shouldShowStagedRuntimePill,
    writeDismissedStagedUpdateToken,
  } = await import('../src/lib/staged-runtime-update');

  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      backing.set(key, value);
    },
    removeItem: (key: string) => {
      backing.delete(key);
    },
  };

  assert.equal(readDismissedStagedUpdateToken(storage), null);
  const v041Token = getStagedUpdateVersionToken('0.4.1');
  writeDismissedStagedUpdateToken(v041Token, storage);
  assert.equal(readDismissedStagedUpdateToken(storage), '0.4.1');

  assert.equal(
    shouldShowStagedRuntimePill({
      stagedUpdateReady: true,
      stagedUpdateVersion: '0.4.1',
      restartingRuntimeUpdate: false,
      dismissedToken: readDismissedStagedUpdateToken(storage),
    }),
    false,
  );
  assert.equal(
    shouldShowStagedRuntimePill({
      stagedUpdateReady: true,
      stagedUpdateVersion: '0.4.2',
      restartingRuntimeUpdate: false,
      dismissedToken: readDismissedStagedUpdateToken(storage),
    }),
    true,
  );
  assert.equal(
    shouldShowStagedRuntimePill({
      stagedUpdateReady: true,
      stagedUpdateVersion: '0.4.1',
      restartingRuntimeUpdate: true,
      dismissedToken: readDismissedStagedUpdateToken(storage),
    }),
    true,
  );
  assert.equal(
    shouldShowStagedRuntimePill({
      stagedUpdateReady: true,
      stagedUpdateVersion: '0.4.2',
      restartingRuntimeUpdate: false,
      dismissedToken: null,
      suppressed: true,
    }),
    false,
  );

  assert.deepEqual(
    computeUpdateBadgeSummary({
      hasAppUpdate: false,
      hasStagedRuntimeUpdate: true,
      stagedRuntimeVersion: '0.4.1',
    }),
    {
      count: 1,
      hasAnyUpdate: true,
      hasAppUpdate: false,
      hasStagedRuntimeUpdate: true,
      appLatestVersion: null,
      stagedRuntimeVersion: '0.4.1',
    },
  );
  assert.deepEqual(
    computeUpdateBadgeSummary({
      hasAppUpdate: true,
      appLatestVersion: '0.5.0',
      hasStagedRuntimeUpdate: true,
      stagedRuntimeVersion: '0.4.1',
    }),
    {
      count: 2,
      hasAnyUpdate: true,
      hasAppUpdate: true,
      hasStagedRuntimeUpdate: true,
      appLatestVersion: '0.5.0',
      stagedRuntimeVersion: '0.4.1',
    },
  );
});

test('SettingsModal hydrates staged runtime banner and restarting state from hub-status-store without initialBootstrapSnapshot', async () => {
  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const { I18nProvider, loadI18nNamespace } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  const { applyHubReadinessPatch, setHubRestartingRuntimeUpdate } = await import(
    '../src/stores/hub-status-store'
  );

  await loadI18nNamespace('settings', 'en');

  try {
    applyHubReadinessPatch({
      bootstrap: {
        phase: 'ready',
        ready: true,
        percent: 100,
        needsReboot: false,
        error: null,
        errorCode: null,
        stagedUpdateReady: true,
        stagedUpdateVersion: '0.4.1',
      },
    });
    setHubRestartingRuntimeUpdate(true);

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
            theme: 'dark',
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

    assert.match(html, /data-testid="staged-runtime-update-banner"/);
    assert.match(html, /v0\.4\.1/);
    assert.match(html, /Applying staged runtime update/);
    assert.match(html, /Restarting Runtime/);
  } finally {
    setHubRestartingRuntimeUpdate(false);
    applyHubReadinessPatch({
      bootstrap: {
        phase: 'ready',
        ready: true,
        percent: 100,
        needsReboot: false,
        error: null,
        errorCode: null,
        stagedUpdateReady: false,
        stagedUpdateVersion: null,
      },
    });
  }
});
