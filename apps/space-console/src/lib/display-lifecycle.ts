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

interface WaylandReconnectDelayInput {
  retryCount: number;
  hasSyncedOnce: boolean;
}

/**
 * Computes the reconnect delay for `/ws/display`.
 * Uses a fast boot tier (100 ms, then 150 ms) for transient disconnects before the first `synced`
 * event, then falls back to the steady-state 600 ms -> 3000 ms backoff schedule.
 */
export function computeWaylandReconnectDelayMs(input: WaylandReconnectDelayInput): number {
  const attempt = Math.max(1, Math.floor(input.retryCount));
  if (!input.hasSyncedOnce) {
    if (attempt === 1) return 100;
    if (attempt === 2) return 150;
    return Math.min(3000, 600 + (attempt - 3) * 500);
  }
  return Math.min(3000, 600 + (attempt - 1) * 500);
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
