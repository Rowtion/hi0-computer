import type { ManagedSessionSummary } from '@hi0/protocol';

function cloneSessionSummary(summary: ManagedSessionSummary): ManagedSessionSummary {
  return {
    ...summary,
    ...(summary.usage ? { usage: { ...summary.usage } } : {}),
    ...(summary.budget ? { budget: { ...summary.budget } } : {}),
    ...(summary.pendingQuestion
      ? { pendingQuestion: structuredClone(summary.pendingQuestion) }
      : {}),
  };
}

/**
 * Bounded in-memory LRU cache of hydrated `ManagedSessionSummary` records.
 * Clones entries on write and read so callers cannot mutate cached objects.
 */
export class SessionSummaryCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, ManagedSessionSummary>();

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get(sessionId: string): ManagedSessionSummary | undefined {
    const cached = this.entries.get(sessionId);
    if (!cached) return undefined;
    // Refresh recency for LRU eviction
    this.entries.delete(sessionId);
    this.entries.set(sessionId, cached);
    return cloneSessionSummary(cached);
  }

  set(sessionId: string, summary: ManagedSessionSummary): void {
    if (this.entries.has(sessionId)) {
      this.entries.delete(sessionId);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(sessionId, cloneSessionSummary(summary));
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
  }
}
