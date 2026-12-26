import type { VmLifecycleState } from '../stores/hub-status-store';

interface WaylandDisplayPauseInput {
  vmLifecycleState: VmLifecycleState;
  waylandReady: boolean;
  awaitingResumeReady: boolean;
}

interface WaylandDisplayConnectInput extends WaylandDisplayPauseInput {
  hasEverBeenReady: boolean;
  displaySleeping: boolean;
}

/**
 * Returns true while the VM is intentionally paused or resuming from an intentional
 * pause before Wayland has reported ready again.
 */
export function isWaylandDisplayPaused(input: WaylandDisplayPauseInput): boolean {
  if (input.vmLifecycleState === 'paused') return true;
  return input.awaitingResumeReady && !input.waylandReady;
}

/**
 * Determines whether WlandStage should maintain an active `/ws/display` connection.
 * Preserves `hasEverBeenReady` reconnect behavior for transient hub/compositor restarts
 * while the VM is running, while pausing display connections during intentional VM pause.
 */
export function shouldConnectWaylandDisplay(input: WaylandDisplayConnectInput): boolean {
  if (!input.hasEverBeenReady || input.displaySleeping) return false;
  return !isWaylandDisplayPaused(input);
}

/**
 * Returns true when the centered paused workspace card should be rendered on the stage.
 */
export function shouldShowPausedStageCard(input: {
  vmLifecycleState: VmLifecycleState;
  displayPaused: boolean;
  hasBootstrapIssue: boolean;
}): boolean {
  if (input.hasBootstrapIssue) return false;
  return input.vmLifecycleState === 'paused' || input.displayPaused;
}

/**
 * Returns true when the desktop audio control pill should be mounted on the stage.
 * Hides inactive audio controls while the workspace display is paused.
 */
export function shouldShowStageAudioControl(input: {
  waylandReady: boolean;
  hasEverBeenReady: boolean;
  displayPaused: boolean;
}): boolean {
  return (input.waylandReady || input.hasEverBeenReady) && !input.displayPaused;
}

/**
 * Returns true when launching a guest app should queue the launch and trigger workspace
 * resume instead of posting immediately to `/api/apps/launch`.
 */
export function shouldQueueLaunchOnPausedVm(input: {
  vmLifecycleState: VmLifecycleState;
  resuming: boolean;
  waylandReady: boolean;
}): boolean {
  if (input.vmLifecycleState === 'paused') return true;
  return input.resuming && !input.waylandReady;
}

/**
 * Returns true when a queued guest app launch is ready to be flushed after resume.
 */
export function shouldFlushQueuedAppLaunch(input: {
  queuedAppId: string | null;
  waylandReady: boolean;
  vmLifecycleState: VmLifecycleState;
}): boolean {
  return Boolean(input.queuedAppId) && input.waylandReady && input.vmLifecycleState !== 'paused';
}
