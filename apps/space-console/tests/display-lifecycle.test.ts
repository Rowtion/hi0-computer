import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_LOCALE, getLocale, setLocale } from '../src/i18n';
import {
  isWaylandDisplayPaused,
  shouldConnectWaylandDisplay,
  shouldFlushQueuedAppLaunch,
  shouldQueueLaunchOnPausedVm,
  shouldShowPausedStageCard,
  shouldShowStageAudioControl,
} from '../src/lib/display-lifecycle';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`)}`,
);

const consoleRoot = resolve(import.meta.dirname, '..');

test('shouldConnectWaylandDisplay gates /ws/display on VM pause and resumes once waylandReady returns', () => {
  // Initial boot before Wayland has ever been ready
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: false,
      displaySleeping: false,
      vmLifecycleState: 'stopped',
      waylandReady: false,
      awaitingResumeReady: false,
    }),
    false,
  );

  // Running and ready -> connected
  assert.equal(
    isWaylandDisplayPaused({
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: false,
    }),
    false,
  );
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: false,
    }),
    true,
  );

  // Entering intentional VM pause -> paused and disconnected even though hasEverBeenReady is latched true
  assert.equal(
    isWaylandDisplayPaused({
      vmLifecycleState: 'paused',
      waylandReady: false,
      awaitingResumeReady: true,
    }),
    true,
  );
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'paused',
      waylandReady: false,
      awaitingResumeReady: true,
    }),
    false,
  );

  // Immediately on pause render before awaitingResumeReady effect latches -> still paused
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'paused',
      waylandReady: false,
      awaitingResumeReady: false,
    }),
    false,
  );

  // Resume in progress (vmLifecycleState left 'paused', waiting for waylandReady to become true)
  assert.equal(
    isWaylandDisplayPaused({
      vmLifecycleState: 'running',
      waylandReady: false,
      awaitingResumeReady: true,
    }),
    true,
  );
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'running',
      waylandReady: false,
      awaitingResumeReady: true,
    }),
    false,
  );

  // Resumed and waylandReady is true -> immediately reconnects even before awaitingResumeReady clears
  assert.equal(
    isWaylandDisplayPaused({
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: true,
    }),
    false,
  );
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: true,
    }),
    true,
  );
});

test('shouldConnectWaylandDisplay preserves reconnect behavior for unexpected wlandr crashes and host sleep', () => {
  // Unexpected wlandr crash while VM is running -> waylandReady drops to false, but display stays active for backoff retries
  assert.equal(
    isWaylandDisplayPaused({
      vmLifecycleState: 'running',
      waylandReady: false,
      awaitingResumeReady: false,
    }),
    false,
  );
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'running',
      waylandReady: false,
      awaitingResumeReady: false,
    }),
    true,
  );

  // Host browser tab hidden sleep still pauses display independently of VM lifecycle
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: true,
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: false,
    }),
    false,
  );
});

test('App passes vmLifecycleState and WlandStage gates /ws/display, retry state, and status pills on pause', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');

  assert.match(
    appSrc,
    /<WlandStage[\s\S]*?vmLifecycleState=\{hubStatus\.vmLifecycleState\}/,
    'App.tsx must pass hubStatus.vmLifecycleState to WlandStage',
  );

  assert.match(
    stageSrc,
    /vmLifecycleState\?:\s*VmLifecycleState/,
    'WlandStageProps must accept vmLifecycleState',
  );
  assert.match(
    stageSrc,
    /const displayPaused = isWaylandDisplayPaused\(\{/,
    'WlandStage must compute displayPaused via isWaylandDisplayPaused',
  );
  assert.match(
    stageSrc,
    /const shouldConnectDisplay = shouldConnectWaylandDisplay\(\{/,
    'WlandStage must compute shouldConnectDisplay via shouldConnectWaylandDisplay',
  );
  assert.match(
    stageSrc,
    /if \(!el \|\| !shouldConnectDisplay\) return;/,
    'WlandStage /ws/display effect must gate on shouldConnectDisplay',
  );
  assert.match(
    stageSrc,
    /\}, \[shouldConnectDisplay, reconnectTick, clientId\]\);/,
    'WlandStage /ws/display effect dependencies must include shouldConnectDisplay',
  );
  assert.match(
    stageSrc,
    /if \(!displayPaused\) return;\s*retryCountRef\.current = 0;\s*setTakenOver\(false\);/,
    'WlandStage must reset retryCountRef and takenOver when entering displayPaused',
  );
  assert.match(
    stageSrc,
    /const stageStatusNotice = bootstrapIssue \|\| hideWaylandDisplayPill \|\| displayPaused/,
    'WlandStage must suppress stageStatusNotice screen-reader announcements while displayPaused',
  );
  assert.match(
    stageSrc,
    /linkStatus === 'error' && !hideWaylandDisplayPill && !displayPaused/,
    'WlandStage must hide the Reconnect error pill while displayPaused',
  );
  assert.match(
    stageSrc,
    /linkStatus === 'reconnecting' && !hideWaylandDisplayPill && !displayPaused/,
    'WlandStage must hide the reconnecting status pill while displayPaused',
  );
  // Guardrails: preserve backoff reconnect escalation and takenOver handling
  assert.match(
    stageSrc,
    /setLinkStatus\(retryCountRef\.current >= 5 \? 'error' : 'reconnecting'\)/,
    'WlandStage must preserve 5-retry escalation to error status when VM is running',
  );
  assert.match(
    stageSrc,
    /if \(ev\.takenOver\) \{\s*setTakenOver\(true\);\s*setLinkStatus\('error'\);/,
    'WlandStage must preserve takenOver handling',
  );
});

test('shouldShowPausedStageCard and shouldShowStageAudioControl gate stage UI on pause/resume', () => {
  assert.equal(
    shouldShowPausedStageCard({
      vmLifecycleState: 'paused',
      displayPaused: true,
      hasBootstrapIssue: false,
    }),
    true,
  );
  assert.equal(
    shouldShowPausedStageCard({
      vmLifecycleState: 'running',
      displayPaused: true,
      hasBootstrapIssue: false,
    }),
    true,
  );
  assert.equal(
    shouldShowPausedStageCard({
      vmLifecycleState: 'paused',
      displayPaused: true,
      hasBootstrapIssue: true,
    }),
    false,
  );
  assert.equal(
    shouldShowPausedStageCard({
      vmLifecycleState: 'running',
      displayPaused: false,
      hasBootstrapIssue: false,
    }),
    false,
  );

  // StageAudioControl hides while displayPaused is true and reappears when resumed
  assert.equal(
    shouldShowStageAudioControl({
      waylandReady: false,
      hasEverBeenReady: true,
      displayPaused: true,
    }),
    false,
  );
  assert.equal(
    shouldShowStageAudioControl({
      waylandReady: true,
      hasEverBeenReady: true,
      displayPaused: false,
    }),
    true,
  );
});

test('shouldQueueLaunchOnPausedVm and shouldFlushQueuedAppLaunch coordinate dock auto-resume', () => {
  assert.equal(
    shouldQueueLaunchOnPausedVm({
      vmLifecycleState: 'paused',
      resuming: false,
      waylandReady: false,
    }),
    true,
  );
  assert.equal(
    shouldQueueLaunchOnPausedVm({
      vmLifecycleState: 'running',
      resuming: true,
      waylandReady: false,
    }),
    true,
  );
  assert.equal(
    shouldQueueLaunchOnPausedVm({
      vmLifecycleState: 'running',
      resuming: false,
      waylandReady: true,
    }),
    false,
  );

  assert.equal(
    shouldFlushQueuedAppLaunch({
      queuedAppId: 'foot',
      waylandReady: false,
      vmLifecycleState: 'paused',
    }),
    false,
  );
  assert.equal(
    shouldFlushQueuedAppLaunch({
      queuedAppId: 'foot',
      waylandReady: false,
      vmLifecycleState: 'running',
    }),
    false,
  );
  assert.equal(
    shouldFlushQueuedAppLaunch({
      queuedAppId: 'foot',
      waylandReady: true,
      vmLifecycleState: 'running',
    }),
    true,
  );
  assert.equal(
    shouldFlushQueuedAppLaunch({
      queuedAppId: null,
      waylandReady: true,
      vmLifecycleState: 'running',
    }),
    false,
  );
});

test('PausedStageCard renders plain-language paused copy, actions, and resuming state', async () => {
  const { PausedStageCard } = await import('../src/components/PausedStageCard.js');
  const prevLocale = getLocale();
  try {
    await setLocale('en', { persist: false });

    const idleHtml = renderToStaticMarkup(
      React.createElement(PausedStageCard, {
        resuming: false,
        onResumeVm: () => {},
        onOpenMaintenanceSettings: () => {},
      }),
    );
    assert.ok(idleHtml.includes('Workspace paused'));
    assert.ok(idleHtml.includes('Your files, installed apps, and settings are saved.'));
    assert.ok(idleHtml.includes('Resume Workspace'));
    assert.ok(idleHtml.includes('Maintenance Settings'));
    assert.ok(idleHtml.includes('data-stage-paused="true"'));
    assert.ok(!idleHtml.includes('disabled=""'));

    const resumingHtml = renderToStaticMarkup(
      React.createElement(PausedStageCard, {
        resuming: true,
        onResumeVm: () => {},
        onOpenMaintenanceSettings: () => {},
      }),
    );
    assert.ok(resumingHtml.includes('Resuming…'));
    assert.ok(resumingHtml.includes('disabled=""'));
  } finally {
    await setLocale(prevLocale || DEFAULT_LOCALE, { persist: false });
  }
});

test('App and WlandStage wire paused stage card, audio hiding, live announcement, and dock auto-resume guard', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  const enSettings = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/settings.json'), 'utf8'),
  ) as Record<string, string>;

  assert.match(
    appSrc,
    /<WlandStage[\s\S]*?resuming=\{resuming\}[\s\S]*?onResumeVm=\{handleStageResumeVm\}[\s\S]*?onOpenMaintenanceSettings=\{handleStageOpenMaintenanceSettings\}/,
    'App.tsx must wire resuming, onResumeVm, and onOpenMaintenanceSettings into WlandStage',
  );
  assert.match(
    appSrc,
    /shouldQueueLaunchOnPausedVm\(\{[\s\S]*?setPendingResumeAppId\(id\);[\s\S]*?desktop\.launch\.resumingForApp[\s\S]*?handleResumeVm\(\)/,
    'App.tsx launchApp must queue guest app ID, toast, and resume when paused',
  );
  assert.match(
    appSrc,
    /if \(!res\.ok \|\| !data\.ok\) \{\s*setPendingResumeAppId\(null\);/,
    'App.tsx handleResumeVm must clear queued app ID when resume returns an error',
  );
  assert.match(
    appSrc,
    /shouldFlushQueuedAppLaunch\(\{[\s\S]*?setPendingResumeAppId\(null\);[\s\S]*?launchApp\(appId\)/,
    'App.tsx must flush queued app launch once waylandReady becomes true',
  );

  assert.match(
    stageSrc,
    /shouldShowPausedStageCard\(\{[\s\S]*?<PausedStageCard/,
    'WlandStage must render PausedStageCard when paused',
  );
  assert.match(
    stageSrc,
    /shouldShowStageAudioControl\(\{ waylandReady, hasEverBeenReady, displayPaused \}\)/,
    'WlandStage must hide StageAudioControl while displayPaused is true',
  );
  assert.match(
    stageSrc,
    /if \(displayPaused && !wasDisplayPausedRef\.current\) \{\s*announce\(t\('stage\.paused\.announced'\)/,
    'WlandStage must announce paused state via useLiveAnnouncer when displayPaused transitions to true',
  );

  // Requirement 7: English maintenance strings must avoid internal VM or guest jargon
  const maintenanceKeys = [
    'settings.general.maintenanceDesc',
    'settings.general.pauseVm',
    'settings.general.pauseVmDesc',
    'settings.general.pauseButton',
    'settings.general.pausing',
    'settings.general.resumeButton',
    'settings.general.resuming',
    'settings.general.vmStateRunning',
    'settings.general.vmStatePaused',
    'settings.general.vmStateStopped',
    'settings.general.localModeDisabled',
    'settings.general.checkpointsTitle',
    'settings.general.checkpointsDesc',
    'settings.general.checkpointRestoreConfirmWarning',
  ];
  for (const key of maintenanceKeys) {
    const value = enSettings[key];
    assert.ok(typeof value === 'string' && value.length > 0, `missing ${key}`);
    assert.doesNotMatch(value, /\bVM\b/i, `${key} must not contain VM jargon: ${value}`);
    assert.doesNotMatch(value, /\bguest\b/i, `${key} must not contain guest jargon: ${value}`);
  }
});
