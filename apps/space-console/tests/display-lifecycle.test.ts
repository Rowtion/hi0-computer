import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isWaylandDisplayPaused,
  shouldConnectWaylandDisplay,
} from '../src/lib/display-lifecycle';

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
