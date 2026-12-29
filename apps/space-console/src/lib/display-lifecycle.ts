import { isDesktopGuiApp, type GuestAppInfo } from '../app-catalog';
import type { VmLifecycleState } from '../stores/hub-status-store';

export const WAYLAND_IDLE_DISCONNECT_MS = 5_000;

interface WaylandDisplayPauseInput {
  vmLifecycleState: VmLifecycleState;
  waylandReady: boolean;
  awaitingResumeReady: boolean;
}

interface WaylandDisplayConnectInput extends WaylandDisplayPauseInput {
  hasEverBeenReady: boolean;
  displaySleeping: boolean;
  hasWaylandDemand?: boolean;
}

interface WaylandDisplayDemandInput {
  waylandWindowCount: number;
  apps: readonly Pick<GuestAppInfo, 'id' | 'kind' | 'running'>[];
  waylandLaunchPending?: boolean;
  actionHighlightWindowKey?: string | null;
  hostBrowserWindowKey?: string;
}

/**
 * Returns true if any non-browser app launch is currently in flight.
 */
export function hasPendingWaylandLaunch(launchingIds: ReadonlySet<string>): boolean {
  for (const id of launchingIds) {
    if (id !== 'chromium') return true;
  }
  return false;
}

/**
 * Returns true when there is active demand for a Wayland `/ws/display` session:
 * open Wayland windows, running non-browser desktop GUI apps, pending non-browser launches,
 * or an agent highlight targeting a non-browser window.
 */
export function hasWaylandDisplayDemand(input: WaylandDisplayDemandInput): boolean {
  if (input.waylandWindowCount > 0) return true;
  if (input.waylandLaunchPending) return true;
  if (
    input.apps.some(
      (app) => app.running && app.id !== 'chromium' && isDesktopGuiApp(app),
    )
  ) {
    return true;
  }
  const hostBrowserKey = input.hostBrowserWindowKey ?? '__hi0_browser__';
  if (
    input.actionHighlightWindowKey &&
    input.actionHighlightWindowKey !== hostBrowserKey
  ) {
    return true;
  }
  return false;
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
 * while the VM is running, while pausing display connections during intentional VM pause
 * or when there is no active Wayland demand.
 */
export function shouldConnectWaylandDisplay(input: WaylandDisplayConnectInput): boolean {
  if (!input.hasEverBeenReady || input.displaySleeping) return false;
  if (input.hasWaylandDemand === false) return false;
  return !isWaylandDisplayPaused(input);
}
