const OUTPUTS_SEEN_AT_KEY = 'hi0.outputs.seenAtMs';

export interface OutputTimestampItem {
  mtimeMs: number;
  isDirectory?: boolean;
}

export function readOutputsSeenAtMs(): number | null {
  try {
    const raw = localStorage.getItem(OUTPUTS_SEEN_AT_KEY);
    if (!raw) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

export function writeOutputsSeenAtMs(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    localStorage.setItem(OUTPUTS_SEEN_AT_KEY, String(Math.floor(ms)));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function computeMaxOutputMtimeMs(outputs: readonly OutputTimestampItem[]): number {
  let maxMs = 0;
  for (const item of outputs) {
    if (item.isDirectory) continue;
    if (Number.isFinite(item.mtimeMs) && item.mtimeMs > maxMs) {
      maxMs = item.mtimeMs;
    }
  }
  return maxMs;
}

/**
 * Count newly produced workspace output files that the user has not viewed yet.
 * Returns 0 until a baseline watermark (`seenAtMs`) is established so pre-existing
 * historical workspace files do not trigger persistent unread badges.
 */
export function countUnseenOutputs(
  outputs: readonly OutputTimestampItem[],
  seenAtMs: number | null,
): number {
  if (seenAtMs === null) return 0;
  let count = 0;
  for (const item of outputs) {
    if (item.isDirectory) continue;
    if (Number.isFinite(item.mtimeMs) && item.mtimeMs > seenAtMs) {
      count += 1;
    }
  }
  return count;
}
