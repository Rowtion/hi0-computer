/**
 * Formats an elapsed duration in seconds as a compact `m:ss` clock string.
 * Negative values clamp to `0:00` and fractional values are floored.
 */
export function formatCompactElapsedClock(elapsedSeconds: number): string {
  const safe = Math.max(0, Math.floor(elapsedSeconds));
  const mins = Math.floor(safe / 60);
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

/**
 * Formats an elapsed duration in milliseconds as a compact `m:ss` clock string.
 */
export function formatCompactElapsedClockMs(elapsedMs: number): string {
  return formatCompactElapsedClock(elapsedMs / 1000);
}
