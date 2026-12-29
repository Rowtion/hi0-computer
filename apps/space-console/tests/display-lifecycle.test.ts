import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  hasPendingWaylandLaunch,
  hasWaylandDisplayDemand,
  isWaylandDisplayPaused,
  shouldConnectWaylandDisplay,
  WAYLAND_IDLE_DISCONNECT_MS,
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

test('shouldConnectWaylandDisplay stays disconnected with zero Wayland demand and connects on demand', () => {
  assert.equal(WAYLAND_IDLE_DISCONNECT_MS, 5_000);

  // Zero-demand startup on an idle Home desktop or Host Browser-only session
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: false,
      hasWaylandDemand: false,
    }),
    false,
  );

  // Demand arises (launch, open window, running GUI app, or idle grace) -> connects immediately
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: false,
      hasWaylandDemand: true,
    }),
    true,
  );

  // VM pause still disconnects even when Wayland demand is true
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: false,
      vmLifecycleState: 'paused',
      waylandReady: false,
      awaitingResumeReady: true,
      hasWaylandDemand: true,
    }),
    false,
  );

  // Hidden-tab sleep still disconnects even when Wayland demand is true
  assert.equal(
    shouldConnectWaylandDisplay({
      hasEverBeenReady: true,
      displaySleeping: true,
      vmLifecycleState: 'running',
      waylandReady: true,
      awaitingResumeReady: false,
      hasWaylandDemand: true,
    }),
    false,
  );
});

test('hasPendingWaylandLaunch and hasWaylandDisplayDemand isolate Host Browser and detect Wayland demand', () => {
  // Launch detection: empty or Host Browser ('chromium') only -> no Wayland launch demand
  assert.equal(hasPendingWaylandLaunch(new Set()), false);
  assert.equal(hasPendingWaylandLaunch(new Set(['chromium'])), false);
  assert.equal(hasPendingWaylandLaunch(new Set(['foot'])), true);
  assert.equal(hasPendingWaylandLaunch(new Set(['chromium', 'libreoffice'])), true);

  // Idle Home desktop: no windows, no running apps, no launch, no highlight
  assert.equal(
    hasWaylandDisplayDemand({
      waylandWindowCount: 0,
      apps: [
        { id: 'chromium', kind: 'builtin', running: false },
        { id: 'foot', kind: 'builtin', running: false },
      ],
      waylandLaunchPending: false,
      actionHighlightWindowKey: null,
    }),
    false,
  );

  // Host Browser-only session: running chromium + Host Browser action highlight + non-GUI CLI/hidden daemon
  assert.equal(
    hasWaylandDisplayDemand({
      waylandWindowCount: 0,
      apps: [
        { id: 'chromium', kind: 'builtin', running: true },
        { id: 'python3', kind: 'cli', running: true },
        { id: 'foot-server', kind: 'desktop', running: true },
      ],
      waylandLaunchPending: false,
      actionHighlightWindowKey: '__hi0_browser__',
    }),
    false,
  );

  // Open Wayland window -> demand is true
  assert.equal(
    hasWaylandDisplayDemand({
      waylandWindowCount: 1,
      apps: [{ id: 'chromium', kind: 'builtin', running: true }],
      waylandLaunchPending: false,
      actionHighlightWindowKey: null,
    }),
    true,
  );

  // Console reload while a guest GUI app is already running (/api/status vm.apps[].running)
  assert.equal(
    hasWaylandDisplayDemand({
      waylandWindowCount: 0,
      apps: [
        { id: 'chromium', kind: 'builtin', running: false },
        { id: 'foot', kind: 'builtin', running: true },
      ],
      waylandLaunchPending: false,
      actionHighlightWindowKey: null,
    }),
    true,
  );

  // Launch-triggered connect before the Wayland window maps
  assert.equal(
    hasWaylandDisplayDemand({
      waylandWindowCount: 0,
      apps: [],
      waylandLaunchPending: true,
      actionHighlightWindowKey: null,
    }),
    true,
  );

  // Agent highlight targeting a non-browser Wayland window
  assert.equal(
    hasWaylandDisplayDemand({
      waylandWindowCount: 0,
      apps: [],
      waylandLaunchPending: false,
      actionHighlightWindowKey: '1:42',
    }),
    true,
  );
});

test('App passes waylandLaunchPending and WlandStage gates /ws/display with idle grace and pill suppression', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');

  assert.match(
    appSrc,
    /const waylandLaunchPending = hasPendingWaylandLaunch\(launchingIds\);/,
    'App.tsx must derive waylandLaunchPending from launchingIds via hasPendingWaylandLaunch',
  );
  assert.match(
    appSrc,
    /<WlandStage[\s\S]*?waylandLaunchPending=\{waylandLaunchPending\}/,
    'App.tsx must pass waylandLaunchPending to WlandStage',
  );

  assert.match(
    stageSrc,
    /waylandLaunchPending\?:\s*boolean/,
    'WlandStageProps must accept optional waylandLaunchPending',
  );
  assert.match(
    stageSrc,
    /const hasWaylandDemand = hasWaylandDisplayDemand\(\{/,
    'WlandStage must compute hasWaylandDemand via hasWaylandDisplayDemand',
  );
  assert.match(
    stageSrc,
    /WAYLAND_IDLE_DISCONNECT_MS/,
    'WlandStage must apply WAYLAND_IDLE_DISCONNECT_MS idle grace period before disconnecting',
  );
  assert.match(
    stageSrc,
    /hasWaylandDemand:\s*hasActiveWaylandDemand/,
    'WlandStage must pass hasActiveWaylandDemand into shouldConnectWaylandDisplay',
  );
  assert.match(
    stageSrc,
    /const stageStatusNotice = bootstrapIssue \|\| hideWaylandDisplayPill \|\| displayPaused \|\| displayIdleDisconnected/,
    'WlandStage must suppress stageStatusNotice while idle-disconnected',
  );
  assert.match(
    stageSrc,
    /linkStatus === 'error' && !hideWaylandDisplayPill && !displayPaused && !displayIdleDisconnected/,
    'WlandStage must hide the Reconnect error pill while idle-disconnected',
  );
  assert.match(
    stageSrc,
    /linkStatus === 'reconnecting' && !hideWaylandDisplayPill && !displayPaused && !displayIdleDisconnected/,
    'WlandStage must hide the reconnecting status pill while idle-disconnected',
  );
});
