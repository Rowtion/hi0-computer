import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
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
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('createLiveAnnouncerController routes polite and assertive channels independently', async () => {
  const { createLiveAnnouncerController } = await import('../src/ui/live-announcer');
  const events: Array<{ politeness: string; message: string }> = [];
  const controller = createLiveAnnouncerController({
    onChange: (politeness, message) => {
      events.push({ politeness, message });
    },
  });

  controller.announce('   ');
  assert.equal(events.length, 0, 'empty or whitespace-only messages must be ignored');

  controller.announce('Copied');
  controller.announce('Connection failed', { politeness: 'assertive' });
  controller.announce('Preview loading', { politeness: 'polite' });

  assert.deepEqual(events, [
    { politeness: 'polite', message: 'Copied' },
    { politeness: 'assertive', message: 'Connection failed' },
    { politeness: 'polite', message: 'Preview loading' },
  ]);

  controller.dispose();
});

test('createLiveAnnouncerController clears and re-injects identical messages on the next animation frame', async () => {
  const { createLiveAnnouncerController } = await import('../src/ui/live-announcer');
  const events: Array<{ politeness: string; message: string }> = [];
  const frames = new Map<number, () => void>();
  let nextHandle = 1;

  const controller = createLiveAnnouncerController({
    onChange: (politeness, message) => {
      events.push({ politeness, message });
    },
    scheduleFrame: (cb) => {
      const handle = nextHandle++;
      frames.set(handle, cb);
      return handle;
    },
    cancelFrame: (handle) => {
      frames.delete(handle);
    },
  });

  controller.announce('Copied', { politeness: 'polite' });
  assert.deepEqual(events, [{ politeness: 'polite', message: 'Copied' }]);

  // Consecutive identical announcement clears synchronously and schedules next-frame re-injection
  controller.announce('Copied', { politeness: 'polite' });
  assert.deepEqual(events, [
    { politeness: 'polite', message: 'Copied' },
    { politeness: 'polite', message: '' },
  ]);
  assert.equal(frames.size, 1, 'should schedule one animation frame for re-injection');

  // Flush animation frame
  for (const [handle, cb] of Array.from(frames.entries())) {
    frames.delete(handle);
    cb();
  }

  assert.deepEqual(events, [
    { politeness: 'polite', message: 'Copied' },
    { politeness: 'polite', message: '' },
    { politeness: 'polite', message: 'Copied' },
  ]);

  // Superseding before frame fires cancels stale frame
  controller.announce('Copied', { politeness: 'polite' });
  assert.equal(frames.size, 1);
  controller.announce('Connection passed', { politeness: 'polite' });
  assert.equal(frames.size, 0, 'pending identical-message frame must be cancelled when superseded');
  assert.equal(events[events.length - 1]?.message, 'Connection passed');

  controller.dispose();
});

test('createLiveAnnouncerController throttles repeated calls within throttleMs per dedupeKey', async () => {
  const { createLiveAnnouncerController } = await import('../src/ui/live-announcer');
  const events: Array<{ politeness: string; message: string }> = [];
  let clock = 1000;

  const controller = createLiveAnnouncerController({
    now: () => clock,
    onChange: (politeness, message) => {
      events.push({ politeness, message });
    },
    scheduleFrame: (cb) => {
      cb();
      return 1;
    },
    cancelFrame: () => {},
  });

  controller.announce('Reconnecting…', {
    politeness: 'polite',
    dedupeKey: 'stage-status:reconnecting',
    throttleMs: 1200,
  });
  assert.equal(events.length, 1);

  // Within throttle window -> suppressed
  clock += 500;
  controller.announce('Reconnecting…', {
    politeness: 'polite',
    dedupeKey: 'stage-status:reconnecting',
    throttleMs: 1200,
  });
  assert.equal(events.length, 1, 'same dedupeKey within throttleMs must be throttled');

  // Different dedupeKey -> allowed immediately
  controller.announce('Disconnected', {
    politeness: 'polite',
    dedupeKey: 'stage-status:disconnected',
    throttleMs: 1200,
  });
  assert.equal(events.length, 2);
  assert.equal(events[1]?.message, 'Disconnected');

  // After throttle window expires -> allowed again
  clock += 800;
  controller.announce('Reconnecting…', {
    politeness: 'polite',
    dedupeKey: 'stage-status:reconnecting',
    throttleMs: 1200,
  });
  assert.equal(events.length, 3);
  assert.equal(events[2]?.message, 'Reconnecting…');

  controller.dispose();
});

test('LiveAnnouncerProvider mounts persistent polite and assertive sr-only regions', async () => {
  const { LiveAnnouncerProvider } = await import('../src/ui');
  const html = renderToStaticMarkup(
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement('div', null, 'app-content'),
    ),
  );

  assert.match(html, /app-content/);
  assert.match(
    html,
    /<div class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-live-announcer="polite"><\/div>/,
    'must pre-mount polite status live region with sr-only class',
  );
  assert.match(
    html,
    /<div class="sr-only" role="alert" aria-live="assertive" aria-atomic="true" data-live-announcer="assertive"><\/div>/,
    'must pre-mount assertive alert live region with sr-only class',
  );
});

test('AppErrorBoundary exposes role=status during reload and role=alert on crash fallback', async () => {
  const { AppErrorBoundary } = await import('../src/components/AppErrorBoundary');

  const reloadingBoundary = new AppErrorBoundary({ children: null });
  reloadingBoundary.state = {
    ...reloadingBoundary.state,
    hasError: true,
    reloading: true,
    isStaleChunk: true,
  };
  const reloadingHtml = renderToStaticMarkup(reloadingBoundary.render() as React.ReactElement);
  assert.match(reloadingHtml, /role="status"/);
  assert.match(reloadingHtml, /aria-live="polite"/);

  const crashBoundary = new AppErrorBoundary({ children: null });
  crashBoundary.state = {
    ...crashBoundary.state,
    hasError: true,
    reloading: false,
    isStaleChunk: false,
  };
  const crashHtml = renderToStaticMarkup(crashBoundary.render() as React.ReactElement);
  assert.match(crashHtml, /role="alert"/);
});

test('main.tsx mounts LiveAnnouncerProvider inside I18nProvider and global.css defines accessible .sr-only', () => {
  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  const i18nIdx = mainSrc.indexOf('<I18nProvider>');
  const announcerIdx = mainSrc.indexOf('<LiveAnnouncerProvider>');
  const appIdx = mainSrc.indexOf('<FusionComputerApp />');
  assert.ok(
    i18nIdx !== -1 && announcerIdx > i18nIdx && appIdx > announcerIdx,
    'main.tsx must mount LiveAnnouncerProvider inside I18nProvider around Fusion routes',
  );

  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8');
  const srOnlyMatch = globalCss.match(/\.sr-only\s*\{([^}]*)\}/);
  assert.ok(srOnlyMatch, 'global.css must define .sr-only utility class');
  assert.doesNotMatch(srOnlyMatch[1], /display\s*:\s*none/i, '.sr-only must never use display: none');
  assert.doesNotMatch(srOnlyMatch[1], /visibility\s*:\s*hidden/i, '.sr-only must never use visibility: hidden');
});

test('LiveSubtitleOverlay omits aria-live from rAF container and routes committed/debounced captions through LiveAnnouncerProvider', async () => {
  const { LiveSubtitleOverlay } = await import('../src/managed-agent/LiveSubtitleOverlay');
  const { DEFAULT_LIVE_SUBTITLE_STYLE } = await import('../src/managed-agent/live-subtitle-style');
  const { I18nProvider } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(LiveSubtitleOverlay, {
          active: true,
          style: DEFAULT_LIVE_SUBTITLE_STYLE,
          docTheme: 'dark',
          userCaption: null,
          assistantCaption: {
            speaker: 'assistant',
            text: 'Deploying the updated build now.',
            final: true,
            updatedAt: Date.now(),
          },
          usePortal: false,
        }),
      ),
    ),
  );

  assert.match(html, /class="hi0-live-subtitles"[^>]*role="region"/);
  assert.doesNotMatch(
    html,
    /class="hi0-live-subtitles"[^>]*aria-live=/,
    'LiveSubtitleOverlay must not attach aria-live to the rAF-mutated subtitle container',
  );

  const subtitleSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/LiveSubtitleOverlay.tsx'),
    'utf8',
  );
  assert.match(subtitleSrc, /useLiveAnnouncer\(\)/);
  assert.match(subtitleSrc, /dedupeKey:\s*'live-subtitle:final'/);
  assert.match(subtitleSrc, /dedupeKey:\s*'live-subtitle:sentence'/);
  assert.match(subtitleSrc, /throttleMs:/);
  assert.match(subtitleSrc, /lastAnnouncedSubtitleRef/);
});
