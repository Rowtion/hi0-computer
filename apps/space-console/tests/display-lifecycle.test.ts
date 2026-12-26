import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  computeWaylandReconnectDelayMs,
  isWaylandDisplayPaused,
  shouldConnectWaylandDisplay,
} from '../src/lib/display-lifecycle';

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

test('computeWaylandReconnectDelayMs uses fast boot retries before first synced and transitions to 600-3000ms steady-state backoff', () => {
  // Boot phase (before first synced): first two retries use fast tier (100ms, 150ms), then 600..3000ms
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 1, hasSyncedOnce: false }), 100);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 2, hasSyncedOnce: false }), 150);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 3, hasSyncedOnce: false }), 600);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 4, hasSyncedOnce: false }), 1100);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 5, hasSyncedOnce: false }), 1600);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 6, hasSyncedOnce: false }), 2100);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 7, hasSyncedOnce: false }), 2600);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 8, hasSyncedOnce: false }), 3000);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 12, hasSyncedOnce: false }), 3000);

  // Steady state (after first synced): existing 600ms -> 3000ms linear backoff
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 1, hasSyncedOnce: true }), 600);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 2, hasSyncedOnce: true }), 1100);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 3, hasSyncedOnce: true }), 1600);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 4, hasSyncedOnce: true }), 2100);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 5, hasSyncedOnce: true }), 2600);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 6, hasSyncedOnce: true }), 3000);
  assert.equal(computeWaylandReconnectDelayMs({ retryCount: 10, hasSyncedOnce: true }), 3000);
});
