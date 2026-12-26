import { useCallback, useSyncExternalStore } from 'react';
import type { LiveActivityEntry, LiveActivityHierarchy } from '../types/activity';

export const MAX_ACTIVITY_ENTRIES = 500;
export const MAX_LIVE_HIERARCHIES = 12;
export const MAX_OUTPUT_TAIL_CHARS = 16_000;

export interface ActivitySummaryMeta {
  runningActivityEntry: LiveActivityEntry | null;
  latestActivityEntry: LiveActivityEntry | null;
  hasEntries: boolean;
}

/**
 * Coarse shell-level slice subscribed by root `App`. Changes ONLY on boolean or
 * agent-identity transitions so tool start/done bursts never re-render the shell.
 */
export interface ActivityShellSlice {
  hasEntries: boolean;
  hasRunningExternalMcpClient: boolean;
  latestUserId: string;
  latestClient: string;
  latestUserDisplayName: string;
  latestUserColor: string;
}

/**
 * Narrow latest-run slice consumed by `SpaceIdleHome` only when `visible` is true.
 */
export interface ActivityLatestRunSlice {
  source: 'hierarchy' | 'entry';
  hierarchyTitle: string;
  entry: LiveActivityEntry | null;
  stepCount: number;
  status: 'running' | 'ok';
}

const EMPTY_ENTRIES: readonly LiveActivityEntry[] = [];
const EMPTY_HIERARCHIES: readonly LiveActivityHierarchy[] = [];

let structuralEntries: readonly LiveActivityEntry[] = EMPTY_ENTRIES;
let liveHierarchies: readonly LiveActivityHierarchy[] = EMPTY_HIERARCHIES;
const outputTails = new Map<string, string>();

let summaryMeta: ActivitySummaryMeta = {
  runningActivityEntry: null,
  latestActivityEntry: null,
  hasEntries: false,
};

let shellSlice: ActivityShellSlice = {
  hasEntries: false,
  hasRunningExternalMcpClient: false,
  latestUserId: '',
  latestClient: '',
  latestUserDisplayName: '',
  latestUserColor: '',
};

let latestRunSlice: ActivityLatestRunSlice | null = null;

const structuralListeners = new Set<() => void>();
const shellSliceListeners = new Set<() => void>();
const outputListeners = new Map<string, Set<() => void>>();

function truncateTail(raw: string | undefined): string {
  if (!raw) return '';
  return raw.length > MAX_OUTPUT_TAIL_CHARS ? raw.slice(-MAX_OUTPUT_TAIL_CHARS) : raw;
}

function emitStructural(): void {
  for (const listener of structuralListeners) {
    listener();
  }
}

function emitShellSlice(): void {
  for (const listener of shellSliceListeners) {
    listener();
  }
}

function emitOutput(actionId: string): void {
  const listeners = outputListeners.get(actionId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of listeners) {
    listener();
  }
}

function recomputeSummaryMeta(): boolean {
  const nextRunning = structuralEntries.find((entry) => entry.status === 'running') ?? null;
  const nextLatest = nextRunning ?? structuralEntries[0] ?? null;
  const nextHasEntries = structuralEntries.length > 0;
  if (
    summaryMeta.runningActivityEntry !== nextRunning ||
    summaryMeta.latestActivityEntry !== nextLatest ||
    summaryMeta.hasEntries !== nextHasEntries
  ) {
    summaryMeta = {
      runningActivityEntry: nextRunning,
      latestActivityEntry: nextLatest,
      hasEntries: nextHasEntries,
    };
  }

  const nextHasRunningExternalMcpClient = Boolean(
    nextRunning && nextRunning.client && nextRunning.client !== 'hi0-builtin',
  );
  const nextLatestUserId = nextLatest?.userId?.trim() || '';
  const nextLatestClient = nextLatest?.client?.trim() || '';
  const nextLatestUserDisplayName = nextLatest?.userDisplayName?.trim() || '';
  const nextLatestUserColor = nextLatest?.userColor?.trim() || '';

  let shellSliceChanged = false;
  if (
    shellSlice.hasEntries !== nextHasEntries ||
    shellSlice.hasRunningExternalMcpClient !== nextHasRunningExternalMcpClient ||
    shellSlice.latestUserId !== nextLatestUserId ||
    shellSlice.latestClient !== nextLatestClient ||
    shellSlice.latestUserDisplayName !== nextLatestUserDisplayName ||
    shellSlice.latestUserColor !== nextLatestUserColor
  ) {
    shellSlice = {
      hasEntries: nextHasEntries,
      hasRunningExternalMcpClient: nextHasRunningExternalMcpClient,
      latestUserId: nextLatestUserId,
      latestClient: nextLatestClient,
      latestUserDisplayName: nextLatestUserDisplayName,
      latestUserColor: nextLatestUserColor,
    };
    shellSliceChanged = true;
  }

  const topHierarchy = liveHierarchies[0] ?? null;
  const topEntry = structuralEntries[0] ?? null;
  let nextLatestRun: ActivityLatestRunSlice | null = null;
  if (topHierarchy) {
    const hierarchyTitle =
      topHierarchy.traceTitle?.trim() ||
      topHierarchy.turnTitle?.trim() ||
      topHierarchy.phases[topHierarchy.phases.length - 1]?.title ||
      '';
    nextLatestRun = {
      source: 'hierarchy',
      hierarchyTitle,
      entry: null,
      stepCount: topHierarchy.stepCount,
      status: topHierarchy.turnStatus === 'running' ? 'running' : 'ok',
    };
  } else if (topEntry) {
    nextLatestRun = {
      source: 'entry',
      hierarchyTitle: '',
      entry: topEntry,
      stepCount: structuralEntries.length,
      status: topEntry.status === 'running' ? 'running' : 'ok',
    };
  }

  if (
    latestRunSlice === null &&
    nextLatestRun === null
  ) {
    // unchanged
  } else if (
    latestRunSlice !== null &&
    nextLatestRun !== null &&
    latestRunSlice.source === nextLatestRun.source &&
    latestRunSlice.hierarchyTitle === nextLatestRun.hierarchyTitle &&
    latestRunSlice.entry === nextLatestRun.entry &&
    latestRunSlice.stepCount === nextLatestRun.stepCount &&
    latestRunSlice.status === nextLatestRun.status
  ) {
    // unchanged
  } else {
    latestRunSlice = nextLatestRun;
  }

  return shellSliceChanged;
}

function pruneOutputTails(entries: readonly LiveActivityEntry[]): void {
  if (outputTails.size <= entries.length) return;
  const activeIds = new Set<string>();
  for (const entry of entries) {
    activeIds.add(entry.actionId);
  }
  for (const actionId of outputTails.keys()) {
    if (!activeIds.has(actionId)) {
      outputTails.delete(actionId);
      emitOutput(actionId);
    }
  }
}

function upsertHierarchy(incoming: LiveActivityHierarchy): void {
  liveHierarchies = [
    incoming,
    ...liveHierarchies.filter((h) => h.traceId !== incoming.traceId),
  ].slice(0, MAX_LIVE_HIERARCHIES);
}

/**
 * Hydrates structural entries, hierarchies, and authoritative output tails from an
 * `activity.snapshot` frame (initial load or WebSocket reconnect).
 */
export function applyActivitySnapshot(
  entries: readonly LiveActivityEntry[],
  hierarchies?: readonly LiveActivityHierarchy[],
): void {
  const capped = entries.slice(0, MAX_ACTIVITY_ENTRIES);
  structuralEntries = capped;
  if (hierarchies !== undefined) {
    liveHierarchies = hierarchies.slice(0, MAX_LIVE_HIERARCHIES);
  }

  const nextIds = new Set<string>();
  const changedOutputIds: string[] = [];

  for (const entry of capped) {
    nextIds.add(entry.actionId);
    const nextTail = truncateTail(entry.outputTail);
    const prevTail = outputTails.get(entry.actionId);
    if (prevTail !== nextTail) {
      outputTails.set(entry.actionId, nextTail);
      changedOutputIds.push(entry.actionId);
    }
  }

  for (const existingId of Array.from(outputTails.keys())) {
    if (!nextIds.has(existingId)) {
      outputTails.delete(existingId);
      changedOutputIds.push(existingId);
    }
  }

  const shellChanged = recomputeSummaryMeta();
  emitStructural();
  if (shellChanged) {
    emitShellSlice();
  }
  for (const actionId of changedOutputIds) {
    emitOutput(actionId);
  }
}

/**
 * Applies an `activity.start` frame, updating structural subscribers and seeding the
 * per-action output tail buffer.
 */
export function applyActivityStart(
  entry: LiveActivityEntry,
  liveHierarchy?: LiveActivityHierarchy,
): void {
  structuralEntries = [
    entry,
    ...structuralEntries.filter((e) => e.actionId !== entry.actionId),
  ].slice(0, MAX_ACTIVITY_ENTRIES);

  if (liveHierarchy) {
    upsertHierarchy(liveHierarchy);
  }

  const nextTail = truncateTail(entry.outputTail);
  const prevTail = outputTails.get(entry.actionId);
  outputTails.set(entry.actionId, nextTail);
  pruneOutputTails(structuralEntries);

  const shellChanged = recomputeSummaryMeta();
  emitStructural();
  if (shellChanged) {
    emitShellSlice();
  }
  if (prevTail !== nextTail) {
    emitOutput(entry.actionId);
  }
}

/**
 * Appends a streaming `activity.chunk` payload to the per-action output buffer.
 * Keeps `structuralEntries` reference unchanged and notifies ONLY output subscribers
 * listening to `actionId`.
 */
export function appendActivityChunk(actionId: string, chunk: string): void {
  if (!actionId || !chunk) return;
  const prev = outputTails.get(actionId) ?? '';
  const combined = `${prev}${chunk}`;
  const next =
    combined.length > MAX_OUTPUT_TAIL_CHARS
      ? combined.slice(-MAX_OUTPUT_TAIL_CHARS)
      : combined;
  if (next === prev) return;
  outputTails.set(actionId, next);
  emitOutput(actionId);
}

/**
 * Applies an `activity.done` frame, updating structural subscribers and reconciling
 * the buffered output tail with the authoritative `entry.outputTail` payload.
 */
export function applyActivityDone(
  entry: LiveActivityEntry,
  liveHierarchy?: LiveActivityHierarchy,
): void {
  structuralEntries = [
    entry,
    ...structuralEntries.filter((e) => e.actionId !== entry.actionId),
  ].slice(0, MAX_ACTIVITY_ENTRIES);

  if (liveHierarchy) {
    upsertHierarchy(liveHierarchy);
  }

  const nextTail = truncateTail(entry.outputTail);
  const prevTail = outputTails.get(entry.actionId);
  outputTails.set(entry.actionId, nextTail);
  pruneOutputTails(structuralEntries);

  const shellChanged = recomputeSummaryMeta();
  emitStructural();
  if (shellChanged) {
    emitShellSlice();
  }
  if (prevTail !== nextTail) {
    emitOutput(entry.actionId);
  }
}

/**
 * Resets the activity store to its initial empty state (used by unit tests).
 */
export function resetActivityStore(): void {
  const prevIds = Array.from(outputTails.keys());
  structuralEntries = EMPTY_ENTRIES;
  liveHierarchies = EMPTY_HIERARCHIES;
  outputTails.clear();
  const shellChanged = recomputeSummaryMeta();
  emitStructural();
  if (shellChanged) {
    emitShellSlice();
  }
  for (const actionId of prevIds) {
    emitOutput(actionId);
  }
}

export function subscribeActivityStructural(listener: () => void): () => void {
  structuralListeners.add(listener);
  return () => {
    structuralListeners.delete(listener);
  };
}

export function subscribeActivityShellSlice(listener: () => void): () => void {
  shellSliceListeners.add(listener);
  return () => {
    shellSliceListeners.delete(listener);
  };
}

export function subscribeActivityOutput(actionId: string, listener: () => void): () => void {
  let set = outputListeners.get(actionId);
  if (!set) {
    set = new Set();
    outputListeners.set(actionId, set);
  }
  set.add(listener);
  return () => {
    const current = outputListeners.get(actionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      outputListeners.delete(actionId);
    }
  };
}

const noopSubscribe = (): (() => void) => () => {};

export function getActivityEntriesSnapshot(): readonly LiveActivityEntry[] {
  return structuralEntries;
}

export function getLiveHierarchiesSnapshot(): readonly LiveActivityHierarchy[] {
  return liveHierarchies;
}

export function getActivitySummaryMetaSnapshot(): ActivitySummaryMeta {
  return summaryMeta;
}

export function getActivityShellSliceSnapshot(): ActivityShellSlice {
  return shellSlice;
}

export function getActivityLatestRunSnapshot(): ActivityLatestRunSlice | null {
  return latestRunSlice;
}

function getRunningEntrySnapshot(): LiveActivityEntry | null {
  return summaryMeta.runningActivityEntry;
}

function getNullSnapshot(): null {
  return null;
}

export function getActivityOutputTail(actionId: string, fallbackTail = ''): string {
  if (outputTails.has(actionId)) {
    return outputTails.get(actionId) ?? '';
  }
  return fallbackTail;
}

export function useActivityEntries(): readonly LiveActivityEntry[] {
  return useSyncExternalStore(
    subscribeActivityStructural,
    getActivityEntriesSnapshot,
    getActivityEntriesSnapshot,
  );
}

export function useLiveHierarchies(): readonly LiveActivityHierarchy[] {
  return useSyncExternalStore(
    subscribeActivityStructural,
    getLiveHierarchiesSnapshot,
    getLiveHierarchiesSnapshot,
  );
}

export function useActivityShellSlice(): ActivityShellSlice {
  return useSyncExternalStore(
    subscribeActivityShellSlice,
    getActivityShellSliceSnapshot,
    getActivityShellSliceSnapshot,
  );
}

/**
 * Subscribes to the narrow latest-run slice only when `enabled` is true.
 * Pass `false` when the consumer (e.g. `SpaceIdleHome`) is hidden or overridden.
 */
export function useActivityLatestRun(enabled = true): ActivityLatestRunSlice | null {
  return useSyncExternalStore(
    enabled ? subscribeActivityStructural : noopSubscribe,
    enabled ? getActivityLatestRunSnapshot : getNullSnapshot,
    enabled ? getActivityLatestRunSnapshot : getNullSnapshot,
  );
}

/**
 * Subscribes to the currently running activity entry only when `enabled` is true.
 * Pass `false` when the consumer (e.g. `StageLiveStreamStrip`) is hidden or overridden.
 */
export function useActivityRunningEntry(enabled = true): LiveActivityEntry | null {
  return useSyncExternalStore(
    enabled ? subscribeActivityStructural : noopSubscribe,
    enabled ? getRunningEntrySnapshot : getNullSnapshot,
    enabled ? getRunningEntrySnapshot : getNullSnapshot,
  );
}

/**
 * Subscribes only to the live `outputTail` buffer for a single `actionId`.
 * Pass `null` / `undefined` to disable subscription (e.g. when a step card is collapsed).
 */
export function useActivityOutputTail(
  actionId: string | null | undefined,
  fallbackTail = '',
): string {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!actionId) return noopSubscribe();
      return subscribeActivityOutput(actionId, listener);
    },
    [actionId],
  );
  const getSnapshot = useCallback(
    () => (actionId ? getActivityOutputTail(actionId, fallbackTail) : fallbackTail),
    [actionId, fallbackTail],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
