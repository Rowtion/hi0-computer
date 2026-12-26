import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const cssLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('OutputThumbnail renders loading placeholder for valid src and OutputFileIcon fallback for empty src', async () => {
  const { OutputThumbnail } = await import('../src/components/OutputThumbnail');

  const loadingHtml = renderToStaticMarkup(
    React.createElement(OutputThumbnail, {
      src: '/api/space/thumb?path=out/chart.png',
      name: 'chart.png',
      iconSize: 16,
    }),
  );
  assert.match(loadingHtml, /class="hi0-output-thumb"/);
  assert.match(loadingHtml, /data-state="loading"/);
  assert.match(loadingHtml, /hi0-output-thumb__placeholder/);
  assert.match(loadingHtml, /<img[^>]+src="\/api\/space\/thumb\?path=out\/chart\.png"/);

  const errorHtml = renderToStaticMarkup(
    React.createElement(OutputThumbnail, {
      src: '',
      name: 'chart.png',
      iconSize: 16,
    }),
  );
  assert.match(errorHtml, /data-state="error"/);
  assert.match(errorHtml, /hi0-output-thumb__fallback/);
  assert.match(errorHtml, /<svg/);
  assert.doesNotMatch(errorHtml, /<img/);
});

test('OutputThumbnail is wired into Activity, OutputsGalleryView, Dock peek cards, SpatialTaskWindowCard, ManagedSessionDetailView, and StepReplayModal', () => {
  const targets = [
    'src/native-apps/Hi0ActivityApp.tsx',
    'src/native-apps/OutputsGalleryView.tsx',
    'src/components/DockOutputsStack.tsx',
    'src/components/SpatialTaskWindowCard.tsx',
    'src/managed-agent/ManagedSessionDetailView.tsx',
    'src/managed-agent/StepReplayModal.tsx',
  ];
  for (const rel of targets) {
    const src = readFileSync(resolve(consoleRoot, rel), 'utf8');
    assert.match(src, /OutputThumbnail/, `${rel} must use shared OutputThumbnail`);
  }
  const gallerySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/OutputsGalleryView.tsx'),
    'utf8',
  );
  assert.doesNotMatch(
    gallerySrc,
    /failedThumbs/,
    'OutputsGalleryView must not latch failedThumbs by path',
  );

  // ManagedSessionDetailView step screenshot thumbnails must use OutputThumbnail instead of bare <img>
  const detailSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx'),
    'utf8',
  );
  assert.doesNotMatch(
    detailSrc,
    /<img[\s\S]*?buildStepScreenshotUrl/,
    'ManagedSessionDetailView must not render bare <img> tags for step screenshots',
  );
  assert.match(
    detailSrc,
    /<OutputThumbnail[\s\S]*?src=\{buildStepScreenshotUrl\(sessionId, shot\.filename\)\}/,
  );

  // StepReplayModal stage tracks loading/loaded/error with img.complete check and Retry fallback; filmstrip uses OutputThumbnail
  const replaySrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/StepReplayModal.tsx'),
    'utf8',
  );
  assert.match(replaySrc, /stageStatus === 'loading'/);
  assert.match(replaySrc, /stageStatus === 'error'/);
  assert.match(replaySrc, /img\.complete/);
  assert.match(replaySrc, /onLoad=\{\(\) => setStageLoad\(\{ key: stageKey, status: 'loaded' \}\)\}/);
  assert.match(replaySrc, /onError=\{\(\) => setStageLoad\(\{ key: stageKey, status: 'error' \}\)\}/);
  assert.match(replaySrc, /activity\.managed\.replayImageLoadFailed/);
  assert.match(replaySrc, /activity\.managed\.replayImageRetry/);
  assert.match(replaySrc, /<OutputThumbnail[\s\S]*?src=\{frame\.imageUrl\}/);
});

test('ModalSuspenseFallback enforces 150ms reveal delay and renders accessible role="status" for modal and inline variants', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { MODAL_SUSPENSE_DELAY_MS, ModalSuspenseFallback } = await import(
    '../src/components/ModalSuspenseFallback'
  );

  assert.equal(MODAL_SUSPENSE_DELAY_MS, 150);

  // Default 150ms delay renders nothing initially (zero flash on cached chunks)
  const delayedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModalSuspenseFallback, null),
    ),
  );
  assert.equal(delayedHtml, '');

  // Revealed modal variant renders accessible status pill
  const modalHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModalSuspenseFallback, { delayMs: 0, variant: 'modal' }),
    ),
  );
  assert.match(modalHtml, /role="status"/);
  assert.match(modalHtml, /aria-live="polite"/);
  assert.match(modalHtml, /hi0-suspense-fallback--modal/);
  assert.match(modalHtml, /hi0-suspense-fallback__pill/);

  // Revealed inline variant renders container-filling status
  const inlineHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModalSuspenseFallback, { delayMs: 0, variant: 'inline' }),
    ),
  );
  assert.match(inlineHtml, /role="status"/);
  assert.match(inlineHtml, /hi0-suspense-fallback--inline/);

  // Verify App.tsx, WlandStage.tsx, Hi0BrowserWindow.tsx, and NativeAppManager.tsx use ModalSuspenseFallback instead of fallback={null}
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /<Suspense fallback=\{<ModalSuspenseFallback \/>\}>[\s\S]*?<SpaceQuickLookOverlay/);
  assert.match(appSrc, /<Suspense fallback=\{<ModalSuspenseFallback \/>\}>[\s\S]*?<SettingsModal/);
  assert.match(appSrc, /<Suspense fallback=\{<ModalSuspenseFallback \/>\}>[\s\S]*?<Hi0Onboarding/);
  assert.doesNotMatch(appSrc, /<Suspense fallback=\{null\}>/);

  const wlandSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(
    wlandSrc,
    /<Suspense fallback=\{<ModalSuspenseFallback variant="inline" \/>\}>[\s\S]*?<HostBrowserViewport/,
  );
  assert.match(
    wlandSrc,
    /<Suspense fallback=\{<ModalSuspenseFallback \/>\}>[\s\S]*?<Hi0BrowserWindow/,
  );
  assert.doesNotMatch(wlandSrc, /<Suspense fallback=\{null\}>/);

  const browserWinSrc = readFileSync(
    resolve(consoleRoot, 'src/components/Hi0BrowserWindow.tsx'),
    'utf8',
  );
  assert.match(
    browserWinSrc,
    /<Suspense[\s\S]*?fallback=\{[\s\S]*?<ModalSuspenseFallback variant="inline" \/>[\s\S]*?\}[\s\S]*?>[\s\S]*?<LazySpatialTaskWindowCard/,
  );
  assert.doesNotMatch(browserWinSrc, /<Suspense fallback=\{null\}>/);

  const navSrc = readFileSync(resolve(consoleRoot, 'src/native-apps/NativeAppManager.tsx'), 'utf8');
  assert.match(navSrc, /<Suspense fallback=\{<ModalSuspenseFallback variant="inline" \/>\}>/);
});

test('SpaceQuickLookOverlay handles image and PDF loading, onLoad/onError, Retry, and Download fallbacks', () => {
  const qlSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  assert.match(qlSrc, /mediaStatus === 'loading'/);
  assert.match(qlSrc, /mediaStatus === 'error'/);
  assert.match(qlSrc, /key=\{`img-err-\$\{activeMeta\.rel\}`\}/);
  assert.match(qlSrc, /onLoad=\{\(\) =>[\s\S]*?status: 'loaded'/);
  assert.match(qlSrc, /onError=\{\(\) =>[\s\S]*?status: 'error'/);
  assert.match(qlSrc, /hubFetch\(mediaFileUrl, \{ method: 'HEAD' \}\)/);
});

test('HostBrowserViewport status pill covers initial connecting, stalled connecting, reconnecting, and interactive CSS', async () => {
  const { HOST_BROWSER_CONNECT_STALL_MS, resolveHostBrowserStatusPill } = await import(
    '../src/components/HostBrowserViewport'
  );

  assert.ok(HOST_BROWSER_CONNECT_STALL_MS > 0);

  // Initial connecting before first frame: visible pill, no reconnect button yet
  assert.deepEqual(resolveHostBrowserStatusPill('connecting', false, false), {
    visible: true,
    mode: 'connecting',
    showReconnectAction: false,
  });

  // Stalled connecting before first frame: visible pill with manual reconnect button
  assert.deepEqual(resolveHostBrowserStatusPill('connecting', false, true), {
    visible: true,
    mode: 'connecting',
    showReconnectAction: true,
  });

  // Connecting after frame already painted: hidden
  assert.deepEqual(resolveHostBrowserStatusPill('connecting', true, false), {
    visible: false,
  });

  // Connected: hidden
  assert.deepEqual(resolveHostBrowserStatusPill('connected', true, false), {
    visible: false,
  });

  // Reconnecting: always visible with manual reconnect button
  assert.deepEqual(resolveHostBrowserStatusPill('reconnecting', true, false), {
    visible: true,
    mode: 'reconnecting',
    showReconnectAction: true,
  });

  // CSS enables pointer-events on action pill and honors prefers-reduced-motion
  const css = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  assert.match(css, /\.hi0-host-browser-status--action\s*\{[\s\S]*?pointer-events:\s*auto/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

  // Reduced motion rules exist in new CSS primitives too
  const thumbCss = readFileSync(resolve(consoleRoot, 'src/components/output-thumbnail.css'), 'utf8');
  assert.match(thumbCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  const modalCss = readFileSync(
    resolve(consoleRoot, 'src/components/modal-suspense-fallback.css'),
    'utf8',
  );
  assert.match(modalCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});
