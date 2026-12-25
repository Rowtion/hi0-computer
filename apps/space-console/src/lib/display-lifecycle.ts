import type { VmLifecycleState } from '../stores/hub-status-store';

export interface WaylandDisplayPauseInput {
  vmLifecycleState: VmLifecycleState;
  waylandReady: boolean;
  awaitingResumeReady: boolean;
}

export interface WaylandDisplayConnectInput extends WaylandDisplayPauseInput {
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
