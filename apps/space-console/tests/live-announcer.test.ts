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

test('HostFolderApprovalBanner wires aria-describedby to hostPath and pending count without duplicate role=alert', async () => {
  const { HostFolderApprovalBanner } = await import('../src/security/HostFolderApprovalBanner');
  const { I18nProvider } = await import('../src/i18n');

  const singleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(HostFolderApprovalBanner, {
        pending: [
          {
            id: 'req-1',
            name: 'repo',
            hostPath: '/Users/dev/repo',
            client: 'Claude',
            requestedAt: Date.now(),
          },
        ],
        onResolved: () => {},
      }),
    ),
  );

  assert.match(singleHtml, /role="alertdialog"/);
  assert.match(singleHtml, /aria-labelledby="hi0-folder-approval-title"/);
  assert.match(singleHtml, /aria-describedby="hi0-folder-approval-path"/);
  assert.match(singleHtml, /id="hi0-folder-approval-path"/);

  const multiHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(HostFolderApprovalBanner, {
        pending: [
          {
            id: 'req-1',
            name: 'repo-a',
            hostPath: '/Users/dev/repo-a',
            client: 'Claude',
            requestedAt: Date.now(),
          },
          {
            id: 'req-2',
            name: 'repo-b',
            hostPath: '/Users/dev/repo-b',
            client: 'Codex',
            requestedAt: Date.now(),
          },
        ],
        onResolved: () => {},
      }),
    ),
  );

  assert.match(
    multiHtml,
    /aria-describedby="hi0-folder-approval-path hi0-folder-approval-count"/,
    'multi-item queue must reference both hostPath and pending count in aria-describedby',
  );
  assert.match(multiHtml, /id="hi0-folder-approval-count"/);

  const bannerSrc = readFileSync(
    resolve(consoleRoot, 'src/security/HostFolderApprovalBanner.tsx'),
    'utf8',
  );
  assert.doesNotMatch(
    bannerSrc,
    /hi0-handoff-bar__error[^>]*role="alert"/,
    'inline approval error must not pair role="alert" with announce()',
  );
});

test('StageLiveStreamStrip omits role=status and aria-live from streaming pre wrapper', async () => {
  const { StageLiveStreamStrip } = await import('../src/components/StageLiveStreamStrip');
  const { I18nProvider } = await import('../src/i18n');

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(StageLiveStreamStrip, {
        visible: true,
        entry: {
          actionId: 'act-1',
          client: 'claude-code',
          tier: 'T3',
          summary: 'Running tests',
          tool: 'shell_exec',
          status: 'running',
          command: 'pnpm test',
          outputTail: 'running tests...\npassed',
          startedAt: Date.now(),
        },
        onOpenActivity: () => {},
      }),
    ),
  );

  assert.match(html, /class="hi0-live-stream"/);
  assert.doesNotMatch(html, /role="status"/, 'StageLiveStreamStrip must not wrap <pre> in role="status"');
  assert.doesNotMatch(html, /aria-live=/, 'StageLiveStreamStrip must not wrap <pre> in aria-live');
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
  const appIdx = mainSrc.indexOf('<App />');
  assert.ok(
    i18nIdx !== -1 && announcerIdx > i18nIdx && appIdx > announcerIdx,
    'main.tsx must mount LiveAnnouncerProvider inside I18nProvider around App',
  );

  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8');
  const srOnlyMatch = globalCss.match(/\.sr-only\s*\{([^}]*)\}/);
  assert.ok(srOnlyMatch, 'global.css must define .sr-only utility class');
  assert.doesNotMatch(srOnlyMatch[1], /display\s*:\s*none/i, '.sr-only must never use display: none');
  assert.doesNotMatch(srOnlyMatch[1], /visibility\s*:\s*hidden/i, '.sr-only must never use visibility: hidden');
});

test('conditionally mounted stage pills and UninstallSection done notice do not duplicate live roles', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const wlandSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  const uninstallSrc = readFileSync(resolve(consoleRoot, 'src/settings/UninstallSection.tsx'), 'utf8');

  assert.doesNotMatch(appSrc, /className="hi0-stage-pill[^"]*"[^>]*role="status"/);
  assert.doesNotMatch(wlandSrc, /className="hi0-stage-pill[^"]*"[^>]*role="status"/);
  assert.doesNotMatch(uninstallSrc, /hi0-macset__uninstall-done[^>]*role="status"/);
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

test('NeedsYouTray, SpiritOrbDock, DiagnosticsSettingsSection, and OutputsGalleryView route status through LiveAnnouncerProvider with ref guards', () => {
  const needsYouSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/NeedsYouTray.tsx'),
    'utf8',
  );
  assert.match(needsYouSrc, /useLiveAnnouncer\(\)/);
  assert.match(needsYouSrc, /announcedQuestionIdRef/);
  assert.match(needsYouSrc, /announcedApprovalIdsRef/);
  assert.match(needsYouSrc, /politeness:\s*'assertive'/);
  assert.match(needsYouSrc, /dedupeKey:\s*`needs-you:question:\$\{reqId\}`/);
  assert.match(needsYouSrc, /dedupeKey:\s*`needs-you:approval:\$\{item\.id\}`/);

  const orbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  assert.match(orbSrc, /useLiveAnnouncer\(\)/);
  assert.match(orbSrc, /lastAnnouncedSidecarKeyRef/);
  assert.match(orbSrc, /dedupeKey:\s*`sidecar:error:\$\{latestSidecar\.queryId\}`/);
  assert.match(orbSrc, /dedupeKey:\s*`sidecar:answer:\$\{latestSidecar\.queryId\}`/);

  const diagSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/DiagnosticsSettingsSection.tsx'),
    'utf8',
  );
  assert.match(diagSrc, /useLiveAnnouncer\(\)/);
  assert.match(diagSrc, /prevErrorRef/);
  assert.match(diagSrc, /prevLoadingRef/);
  assert.match(diagSrc, /politeness:\s*'assertive'[\s\S]{0,60}dedupeKey:\s*'diagnostics:error'/);
  assert.match(diagSrc, /politeness:\s*'polite'[\s\S]{0,60}dedupeKey:\s*'diagnostics:running'/);

  const gallerySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/OutputsGalleryView.tsx'),
    'utf8',
  );
  assert.match(gallerySrc, /useLiveAnnouncer\(\)/);
  assert.match(gallerySrc, /prevSelectionRef/);
  assert.match(gallerySrc, /prevEmptyFilterRef/);
  assert.match(gallerySrc, /dedupeKey:\s*'outputs-gallery:selection'/);
  assert.match(gallerySrc, /dedupeKey:\s*'outputs-gallery:empty-filter'/);
});

test('resolveElapsedMilestone maps 1Hz elapsed ticks to coarse milestones without intermediate noise', async () => {
  const { resolveElapsedMilestone } = await import('../src/ui');
  const milestones = [15, 30, 60] as const;

  assert.equal(resolveElapsedMilestone(-1, milestones), null);
  assert.equal(resolveElapsedMilestone(Number.NaN, milestones), null);
  assert.equal(resolveElapsedMilestone(0, milestones), null);
  assert.equal(resolveElapsedMilestone(14, milestones), null);
  assert.equal(resolveElapsedMilestone(15, milestones), 15);
  assert.equal(resolveElapsedMilestone(29, milestones), 15);
  assert.equal(resolveElapsedMilestone(30, milestones), 30);
  assert.equal(resolveElapsedMilestone(59, milestones), 30);
  assert.equal(resolveElapsedMilestone(60, milestones), 60);
  assert.equal(resolveElapsedMilestone(125, milestones), 60);
  assert.equal(resolveElapsedMilestone(20, []), null);
});

test('createMilestoneAnnouncer gates transitions, debounces manual steps, forwards throttling, and resets cleanly', async () => {
  const { createLiveAnnouncerController, createMilestoneAnnouncer } = await import(
    '../src/ui/live-announcer'
  );
  const events: Array<{ politeness: string; message: string }> = [];
  let clock = 1000;
  const timers = new Map<number, { cb: () => void; delayMs: number }>();
  let nextTimerHandle = 1;

  const liveController = createLiveAnnouncerController({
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

  const milestones = createMilestoneAnnouncer(liveController.announce, {
    scheduleTimer: (cb, delayMs) => {
      const handle = nextTimerHandle++;
      timers.set(handle, { cb, delayMs });
      return handle;
    },
    cancelTimer: (handle) => {
      timers.delete(handle);
    },
  });

  // 1. Transition gating: repeated identical keys (e.g. 1Hz ticks) emit zero announcements
  assert.equal(
    milestones.announceTransition('started', 'Please complete sign-in', {
      group: 'handoff',
      politeness: 'polite',
      dedupeKey: 'handoff:start',
    }),
    true,
  );
  assert.equal(
    milestones.announceTransition('started', 'Please complete sign-in', {
      group: 'handoff',
      politeness: 'polite',
      dedupeKey: 'handoff:start',
    }),
    false,
  );
  assert.deepEqual(events, [{ politeness: 'polite', message: 'Please complete sign-in' }]);

  // 2. Independent groups do not collide; throttling forwards to LiveAnnouncerController
  assert.equal(
    milestones.announceTransition('act-1', 'Searching the web…', {
      group: 'activity',
      politeness: 'polite',
      dedupeKey: 'spirit:activity',
      throttleMs: 1200,
    }),
    true,
  );
  clock += 400;
  assert.equal(
    milestones.announceTransition('act-2', 'Reading page…', {
      group: 'activity',
      politeness: 'polite',
      dedupeKey: 'spirit:activity',
      throttleMs: 1200,
    }),
    false,
    'throttled transition within throttleMs must be suppressed',
  );
  clock += 900;
  assert.equal(
    milestones.announceTransition('act-3', 'Opening file…', {
      group: 'activity',
      politeness: 'polite',
      dedupeKey: 'spirit:activity',
      throttleMs: 1200,
    }),
    true,
  );
  assert.equal(events.length, 3);
  assert.equal(events[2]?.message, 'Opening file…');

  // 3. Debounced transitions coalesce rapid manual steps into one announcement
  assert.equal(
    milestones.announceTransition('frame:1', 'Frame 2 of 5, Completed: Click', {
      group: 'replay-frame',
      politeness: 'polite',
      dedupeKey: 'replay:frame',
      debounceMs: 180,
    }),
    true,
  );
  assert.equal(timers.size, 1);
  assert.equal(
    milestones.announceTransition('frame:2', 'Frame 3 of 5, Completed: Type', {
      group: 'replay-frame',
      politeness: 'polite',
      dedupeKey: 'replay:frame',
      debounceMs: 180,
    }),
    true,
  );
  assert.equal(timers.size, 1, 'subsequent debounced step must cancel the previous pending timer');
  assert.equal(events.length, 3, 'debounced step must not fire synchronously');

  for (const [handle, entry] of Array.from(timers.entries())) {
    timers.delete(handle);
    entry.cb();
  }
  assert.equal(events.length, 4);
  assert.equal(events[3]?.message, 'Frame 3 of 5, Completed: Type');

  // 4. Reset allows re-announcing a previously seen milestone key on a new cycle
  milestones.reset('handoff');
  assert.equal(
    milestones.announceTransition('started', 'Please complete sign-in', {
      group: 'handoff',
      politeness: 'polite',
      dedupeKey: 'handoff:start',
    }),
    true,
  );
  assert.equal(events[events.length - 1]?.message, 'Please complete sign-in');

  // 5. Dispose cancels pending debounced timers
  milestones.announceTransition('frame:3', 'Frame 4 of 5, Completed: Scroll', {
    group: 'replay-frame',
    politeness: 'polite',
    debounceMs: 180,
  });
  assert.equal(timers.size, 1);
  milestones.dispose();
  assert.equal(timers.size, 0);
  liveController.dispose();
});

test('HandoffBanner removes outer live role, uses semantic <time> without span aria-label, and routes milestones through LiveAnnouncer', async () => {
  const { HandoffBanner } = await import('../src/security/HandoffBanner');
  const { I18nProvider } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  const activeHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(HandoffBanner, {
          controlState: 'AWAITING_HUMAN',
          takeoverReason: 'Sign in to continue',
          deadlineAt: Date.now() + 90_000,
          onResumed: () => {},
        }),
      ),
    ),
  );

  assert.match(activeHtml, /class="hi0-handoff-cluster arc-ui"/);
  assert.doesNotMatch(
    activeHtml,
    /hi0-handoff-cluster[^>]*role="status"/,
    'HandoffBanner outer container must not carry role="status"',
  );
  assert.doesNotMatch(
    activeHtml,
    /hi0-handoff-cluster[^>]*aria-live=/,
    'HandoffBanner outer container must not carry aria-live',
  );
  assert.match(
    activeHtml,
    /<time class="hi0-handoff-bar__timer" dateTime="PT\d+S">|<time class="hi0-handoff-bar__timer" datetime="PT\d+S">/,
    'HandoffBanner countdown must use a semantic <time> element',
  );
  assert.doesNotMatch(
    activeHtml,
    /<span[^>]*aria-label=/,
    'HandoffBanner must not place aria-label on any generic <span> element',
  );

  const handoffSrc = readFileSync(resolve(consoleRoot, 'src/security/HandoffBanner.tsx'), 'utf8');
  assert.match(handoffSrc, /useLiveAnnouncer\(\)/);
  assert.match(handoffSrc, /useMilestoneAnnouncer\(\)/);
  assert.match(handoffSrc, /dedupeKey:\s*'handoff:start'/);
  assert.match(handoffSrc, /dedupeKey:\s*'handoff:warning'/);
  assert.match(handoffSrc, /dedupeKey:\s*'handoff:expired'/);
  assert.match(handoffSrc, /politeness:\s*'assertive',\s*dedupeKey:\s*'handoff:error'/);
  assert.doesNotMatch(
    handoffSrc,
    /hi0-handoff-bar__error[^>]*role="alert"/,
    'HandoffBanner inline error must not duplicate role="alert" alongside assertive announce()',
  );
});

test('SpiritOrbDock removes inline live roles from thinking pill and streaming reply and announces via milestones', () => {
  const orbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );

  assert.match(orbSrc, /useMilestoneAnnouncer\(\)/);
  assert.match(orbSrc, /resolveElapsedMilestone\(thinkingElapsedSec,\s*\[15,\s*30,\s*60\]\)/);
  assert.match(orbSrc, /dedupeKey:\s*`spirit:thinking-elapsed:\$\{elapsedMilestone\}`/);
  assert.match(orbSrc, /dedupeKey:\s*'spirit:thinking-activity'/);
  assert.match(orbSrc, /if\s*\(ephemeralReply\.streaming\)\s*\{\s*return;\s*\}/);
  assert.match(orbSrc, /dedupeKey:\s*`spirit:reply-error:\$\{ephemeralReply\.key\}`/);
  assert.match(orbSrc, /dedupeKey:\s*`spirit:reply:\$\{ephemeralReply\.key\}`/);

  const thinkingPillMatch = orbSrc.match(
    /key="spirit-thinking-pill"[\s\S]{0,260}/,
  );
  assert.ok(thinkingPillMatch, 'SpiritOrbDock must render spirit-thinking-pill');
  assert.doesNotMatch(
    thinkingPillMatch[0],
    /role="status"|aria-live=/,
    'hi0-spirit-thinking-pill must not carry role="status" or aria-live',
  );

  const replyMatch = orbSrc.match(
    /key="spirit-ephemeral-reply"[\s\S]{0,260}/,
  );
  assert.ok(replyMatch, 'SpiritOrbDock must render spirit-ephemeral-reply');
  assert.doesNotMatch(
    replyMatch[0],
    /role=/,
    'hi0-spirit-ephemeral-reply must not carry inline role="status" or role="alert"',
  );
});

test('SpaceQuickLookOverlay routes image and PDF loading/error mediaStatus through LiveAnnouncer without duplicate inline role=status', () => {
  const qlSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );

  assert.match(qlSrc, /useMilestoneAnnouncer\(\)/);
  assert.match(qlSrc, /isMediaKind\s*&&\s*mediaStatus === 'loading'/);
  assert.match(qlSrc, /isMediaKind\s*&&\s*mediaStatus === 'error'/);
  assert.match(qlSrc, /politeness:\s*'assertive'/);
  assert.doesNotMatch(
    qlSrc,
    /className="hi0-ql-card hi0-ql-card--media"[\s\S]{0,80}role="status"/,
    'image loading container must not duplicate role="status"',
  );
  assert.doesNotMatch(
    qlSrc,
    /className="hi0-ql-empty-state hi0-ql-frame-loading"[\s\S]{0,80}role="status"/,
    'PDF loading container must not duplicate role="status"',
  );
});

test('SettingsModal announces VM checkpoint create, restore, and delete outcomes via LiveAnnouncer without duplicate role=alert', () => {
  const settingsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/SettingsModal.tsx'),
    'utf8',
  );

  assert.match(settingsSrc, /settings\.general\.checkpointSaving[\s\S]{0,90}politeness:\s*'polite'/);
  assert.match(settingsSrc, /settings\.general\.checkpointCreated[\s\S]{0,90}politeness:\s*'polite'/);
  assert.match(settingsSrc, /settings\.general\.checkpointRestoring[\s\S]{0,90}politeness:\s*'polite'/);
  assert.match(settingsSrc, /settings\.general\.checkpointRestored[\s\S]{0,90}politeness:\s*'polite'/);
  assert.match(settingsSrc, /settings\.general\.checkpointDeleting[\s\S]{0,90}politeness:\s*'polite'/);
  assert.match(settingsSrc, /settings\.general\.checkpointDeleted[\s\S]{0,90}politeness:\s*'polite'/);
  assert.match(settingsSrc, /politeness:\s*'assertive',\s*dedupeKey:\s*'settings:checkpoint-error'/);
  assert.doesNotMatch(
    settingsSrc,
    /hi0-macset__row-error[^>]*role="alert"/,
    'checkpoint inline error must not duplicate role="alert" alongside assertive announce()',
  );
});

test('StepReplayModal announces playback toggles, playback end, and debounced manual frame steps via LiveAnnouncer', () => {
  const replaySrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/StepReplayModal.tsx'),
    'utf8',
  );

  assert.match(replaySrc, /useLiveAnnouncer\(\)/);
  assert.match(replaySrc, /useMilestoneAnnouncer\(\)/);
  assert.match(replaySrc, /activity\.managed\.replayStarted/);
  assert.match(replaySrc, /activity\.managed\.replayPaused/);
  assert.match(replaySrc, /activity\.managed\.replayEnded/);
  assert.match(replaySrc, /activity\.managed\.replayFrameAnnouncement/);
  assert.match(replaySrc, /debounceMs:\s*180/);
  assert.match(replaySrc, /dedupeKey:\s*'replay:playback'/);
  assert.match(replaySrc, /dedupeKey:\s*'replay:frame'/);
});
