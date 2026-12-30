import type { DatabaseSync, StatementSync } from 'node:sqlite';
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
 * Clones entries on write and read so callers cannot mutate cached objects,
 * and tracks SQLite `PRAGMA data_version` so writes from other connections
 * to the same database file automatically invalidate cached summaries.
 */
export class SessionSummaryCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, ManagedSessionSummary>();
  private readonly stmtDataVersion: StatementSync | null;
  private lastDataVersion: number | null = null;

  constructor(maxEntries = 256, db?: DatabaseSync) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.stmtDataVersion = db ? db.prepare('PRAGMA data_version') : null;
  }

  private readDataVersion(): number | null {
    if (!this.stmtDataVersion) return null;
    try {
      const row = this.stmtDataVersion.get() as { data_version?: number } | undefined;
      return typeof row?.data_version === 'number' ? row.data_version : null;
    } catch {
      return null;
    }
  }

  private syncExternalWrites(): void {
    if (!this.stmtDataVersion || this.entries.size === 0) return;
    const current = this.readDataVersion();
    if (current === null || (this.lastDataVersion !== null && current !== this.lastDataVersion)) {
      this.entries.clear();
    }
    this.lastDataVersion = current;
  }

  get(sessionId: string): ManagedSessionSummary | undefined {
    this.syncExternalWrites();
    const cached = this.entries.get(sessionId);
    if (!cached) return undefined;
    // Refresh recency for LRU eviction
    this.entries.delete(sessionId);
    this.entries.set(sessionId, cached);
    return cloneSessionSummary(cached);
  }

  set(sessionId: string, summary: ManagedSessionSummary): void {
    if (this.entries.size === 0) {
      this.lastDataVersion = this.readDataVersion();
    } else {
      this.syncExternalWrites();
    }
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
    if (this.entries.size === 0) {
      this.lastDataVersion = null;
    }
  }

  clear(): void {
    this.entries.clear();
    this.lastDataVersion = null;
  }
}
