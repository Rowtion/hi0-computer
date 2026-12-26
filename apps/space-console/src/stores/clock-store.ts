import { useCallback, useSyncExternalStore } from 'react';

export type ClockIntervalMs = 500 | 1000 | 15000;

interface ClockBucket {
  readonly intervalMs: ClockIntervalMs;
  now: number;
  timerId: number | null;
  readonly listeners: Set<() => void>;
}

const BUCKET_INTERVALS: readonly ClockIntervalMs[] = [500, 1000, 15000];

const buckets = new Map<ClockIntervalMs, ClockBucket>(
  BUCKET_INTERVALS.map((intervalMs) => [
    intervalMs,
    {
      intervalMs,
      now: Date.now(),
      timerId: null,
      listeners: new Set(),
    },
  ]),
);

let visibilityListenerAttached = false;

function isDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return document.visibilityState !== 'hidden';
}

function getBucket(intervalMs: ClockIntervalMs): ClockBucket {
  const bucket = buckets.get(intervalMs);
  if (!bucket) {
    throw new Error(`Unsupported clock interval: ${intervalMs}`);
  }
  return bucket;
}

function hasAnySubscribers(): boolean {
  for (const bucket of buckets.values()) {
    if (bucket.listeners.size > 0) return true;
  }
  return false;
}

function emitBucket(bucket: ClockBucket): void {
  for (const listener of bucket.listeners) {
    listener();
  }
}

function stopBucket(bucket: ClockBucket): void {
  if (bucket.timerId === null) return;
  if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
    window.clearInterval(bucket.timerId);
  }
  bucket.timerId = null;
}

function startBucket(bucket: ClockBucket): void {
  if (bucket.timerId !== null) return;
  if (bucket.listeners.size === 0) return;
  if (!isDocumentVisible()) return;
  if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return;

  bucket.timerId = window.setInterval(() => {
    if (!isDocumentVisible() || bucket.listeners.size === 0) {
      stopBucket(bucket);
      return;
    }
    const nextNow = Date.now();
    if (nextNow !== bucket.now) {
      bucket.now = nextNow;
      emitBucket(bucket);
    }
  }, bucket.intervalMs);
}

function handleVisibilityChange(): void {
  if (!isDocumentVisible()) {
    for (const bucket of buckets.values()) {
      stopBucket(bucket);
    }
    return;
  }

  const freshNow = Date.now();
  for (const bucket of buckets.values()) {
    if (bucket.listeners.size === 0) continue;
    const changed = freshNow !== bucket.now;
    bucket.now = freshNow;
    startBucket(bucket);
    if (changed) {
      emitBucket(bucket);
    }
  }
}

function ensureVisibilityListener(): void {
  if (visibilityListenerAttached) return;
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  document.addEventListener('visibilitychange', handleVisibilityChange);
  visibilityListenerAttached = true;
}

function maybeDetachVisibilityListener(): void {
  if (!visibilityListenerAttached) return;
  if (hasAnySubscribers()) return;
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  visibilityListenerAttached = false;
}

/**
 * Subscribes a listener to a shared, reference-counted, visibility-aware clock bucket.
 * The underlying interval runs only while at least one subscriber exists and the document is visible.
 */
export function subscribeClock(intervalMs: ClockIntervalMs, listener: () => void): () => void {
  const bucket = getBucket(intervalMs);
  const wasIdle = bucket.listeners.size === 0;

  if (wasIdle) {
    bucket.now = Date.now();
  }

  bucket.listeners.add(listener);
  ensureVisibilityListener();
  startBucket(bucket);

  return () => {
    bucket.listeners.delete(listener);
    if (bucket.listeners.size === 0) {
      stopBucket(bucket);
      maybeDetachVisibilityListener();
    }
  };
}

/**
 * Returns the cached snapshot timestamp (ms since epoch) for the given clock bucket.
 */
export function getClockSnapshot(intervalMs: ClockIntervalMs): number {
  return getBucket(intervalMs).now;
}

const noopSubscribe = (): (() => void) => () => {};

/**
 * React hook subscribing a leaf component to a shared visibility-aware clock bucket.
 * Pass `enabled = false` to pause subscription without starting any timer.
 */
export function useClockNow(intervalMs: ClockIntervalMs, enabled = true): number {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) return noopSubscribe();
      return subscribeClock(intervalMs, listener);
    },
    [enabled, intervalMs],
  );
  const getSnapshot = useCallback(
    () => (enabled ? getClockSnapshot(intervalMs) : 0),
    [enabled, intervalMs],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Clears all active timers, listeners, and resets bucket snapshots (used by unit tests).
 */
export function resetClockStore(): void {
  const freshNow = Date.now();
  for (const bucket of buckets.values()) {
    stopBucket(bucket);
    bucket.listeners.clear();
    bucket.now = freshNow;
  }
  maybeDetachVisibilityListener();
}
