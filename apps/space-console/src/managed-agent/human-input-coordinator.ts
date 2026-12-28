/**
 * Termdock Human-Agent Input-Yield & CallbackQueue Coordinator (Phase 2.3)
 *
 * Guarantees smooth human-agent desktop concurrency:
 *  - Suspends background heartbeats while the user is actively typing or using Tab completion.
 *  - Queues async Agent UI callbacks into a FIFO `CallbackQueue` (with optional coalescing by key)
 *    and flushes them strictly after the current human input turn finishes — never stealing focus
 *    during `ArrowDown` / `ArrowUp` / `Tab` / `Escape` navigation or completion menus.
 *  - Provides the default-off Developer Telemetry preference gate so audio/FPS/memory diagnostics
 *    never clutter the user-facing desktop UI.
 */

import { useSyncExternalStore } from 'react';

export interface QueuedAgentCallback {
  id: string;
  coalesceKey?: string;
  run: () => void;
  enqueuedAt: number;
}

export interface HumanInputKeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

export interface HumanInputKeyDecision {
  yieldBackground: boolean;
  preserveFocus: boolean;
  tabCompletionActive: boolean;
}

export interface HumanInputCoordinatorOptions {
  /** Idle duration (ms) after the last keystroke before resuming background callbacks (default 750ms). */
  typingYieldMs?: number;
  /** Idle duration (ms) while Tab completion navigation is active (default 1_500ms). */
  tabCompletionYieldMs?: number;
  /** Clock override for deterministic unit tests. */
  now?: () => number;
}

export class HumanInputCallbackCoordinator {
  private readonly typingYieldMs: number;
  private readonly tabCompletionYieldMs: number;
  private readonly now: () => number;

  private active = false;
  private tabCompletionActive = false;
  private yieldUntilMs = 0;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly queue: QueuedAgentCallback[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(options?: HumanInputCoordinatorOptions) {
    this.typingYieldMs = Math.max(50, options?.typingYieldMs ?? 750);
    this.tabCompletionYieldMs = Math.max(100, options?.tabCompletionYieldMs ?? 1_500);
    this.now = options?.now ?? (() => Date.now());
  }

  get isHumanInputActive(): boolean {
    if (!this.active) return false;
    if (this.now() >= this.yieldUntilMs) {
      this.endTurnAndFlush();
      return false;
    }
    return true;
  }

  get isTabCompletionActive(): boolean {
    return this.isHumanInputActive && this.tabCompletionActive;
  }

  /** True when background heartbeats/polling ticks should yield to active human keyboard input. */
  isHeartbeatSuspended(): boolean {
    return this.isHumanInputActive;
  }

  get pendingCallbackCount(): number {
    return this.queue.length;
  }

  /**
   * Processes a desktop/browser keyboard event and updates human input-yield state so async
   * Agent callbacks never interrupt typing or steal focus on `ArrowDown` / `Tab` / `Escape`.
   */
  noteKeyDown(ev: HumanInputKeyEventLike): HumanInputKeyDecision {
    const key = ev.key;
    if (key === 'Tab') {
      this.tabCompletionActive = true;
      this.markActive(this.tabCompletionYieldMs);
      return { yieldBackground: true, preserveFocus: true, tabCompletionActive: true };
    }
    if (key === 'Escape') {
      const wasTabOpen = this.tabCompletionActive;
      this.tabCompletionActive = false;
      if (wasTabOpen) {
        // Keep focus on the workspace while closing completion popover, then flush shortly
        this.markActive(Math.min(200, this.typingYieldMs));
        return { yieldBackground: true, preserveFocus: true, tabCompletionActive: false };
      }
      this.endTurnAndFlush();
      return { yieldBackground: false, preserveFocus: true, tabCompletionActive: false };
    }
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'ArrowLeft' || key === 'ArrowRight') {
      this.markActive(this.tabCompletionActive ? this.tabCompletionYieldMs : this.typingYieldMs);
      return {
        yieldBackground: true,
        preserveFocus: true,
        tabCompletionActive: this.tabCompletionActive,
      };
    }
    if (key === 'Enter') {
      this.tabCompletionActive = false;
      this.endTurnAndFlush();
      return { yieldBackground: false, preserveFocus: true, tabCompletionActive: false };
    }
    if (
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      (key.length === 1 || key === 'Backspace' || key === 'Delete')
    ) {
      this.markActive(this.typingYieldMs);
      return {
        yieldBackground: true,
        preserveFocus: true,
        tabCompletionActive: this.tabCompletionActive,
      };
    }
    return {
      yieldBackground: this.isHumanInputActive,
      preserveFocus: true,
      tabCompletionActive: this.tabCompletionActive,
    };
  }

  /** Explicitly ends the current human input turn (e.g. on blur/Enter) and drains queued callbacks. */
  endTurnAndFlush(): number {
    this.clearTimer();
    const wasActive = this.active || this.tabCompletionActive;
    this.active = false;
    this.tabCompletionActive = false;
    this.yieldUntilMs = 0;

    let ran = 0;
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      ran += 1;
      try {
        item.run();
      } catch {
        // Isolate callback failures so subsequent queued callbacks still drain
      }
    }
    if (wasActive || ran > 0) {
      this.notifyListeners();
    }
    return ran;
  }

  /**
   * Executes an async Agent callback immediately when the user is idle, or defers it into
   * the FIFO `CallbackQueue` (deduplicating by `coalesceKey`) until the active human input turn ends.
   */
  enqueueCallback(
    id: string,
    run: () => void,
    options?: { coalesceKey?: string },
  ): 'executed' | 'queued' {
    if (!this.isHumanInputActive) {
      run();
      return 'executed';
    }
    const coalesceKey = options?.coalesceKey;
    if (coalesceKey) {
      const existingIdx = this.queue.findIndex((q) => q.coalesceKey === coalesceKey);
      if (existingIdx >= 0) {
        this.queue[existingIdx] = {
          id,
          coalesceKey,
          run,
          enqueuedAt: this.now(),
        };
        return 'queued';
      }
    }
    this.queue.push({ id, coalesceKey, run, enqueuedAt: this.now() });
    this.notifyListeners();
    return 'queued';
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.clearTimer();
    this.queue.length = 0;
    this.active = false;
    this.tabCompletionActive = false;
    this.listeners.clear();
  }

  private markActive(durationMs: number): void {
    this.active = true;
    this.yieldUntilMs = Math.max(this.yieldUntilMs, this.now() + durationMs);
    this.clearTimer();
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (this.now() >= this.yieldUntilMs) {
        this.endTurnAndFlush();
      }
    }, durationMs);
    this.resumeTimer.unref?.();
    this.notifyListeners();
  }

  private clearTimer(): void {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const sharedHumanInputCoordinator = new HumanInputCallbackCoordinator();

// ── Default-off Developer Telemetry Toggle (Audio / FPS / Memory diagnostics) ──

const DEV_TELEMETRY_STORAGE_KEY = 'hi0.developer.telemetry.v1';
const devTelemetryListeners = new Set<() => void>();

export function readPersistedDevTelemetryEnabled(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(DEV_TELEMETRY_STORAGE_KEY);
      return raw === '1' || raw === 'true';
    }
  } catch {
    // Ignore storage access errors
  }
  return false;
}

export function writePersistedDevTelemetryEnabled(enabled: boolean): boolean {
  const next = Boolean(enabled);
  try {
    if (typeof localStorage !== 'undefined') {
      if (next) {
        localStorage.setItem(DEV_TELEMETRY_STORAGE_KEY, '1');
      } else {
        localStorage.removeItem(DEV_TELEMETRY_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage access errors
  }
  for (const listener of devTelemetryListeners) {
    listener();
  }
  return next;
}

export function useDevTelemetryEnabled(): boolean {
  return useSyncExternalStore(
    (listener) => {
      devTelemetryListeners.add(listener);
      return () => devTelemetryListeners.delete(listener);
    },
    readPersistedDevTelemetryEnabled,
    () => false,
  );
}
