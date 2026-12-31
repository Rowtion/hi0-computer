/**
 * SQLite-backed 5-area personal memory store with CJK 2-gram FTS5 (`hi0_memories_fts`),
 * Owner-Only provenance gate, `hi0_memory_pending` approval queue, atomic conflict
 * archiving chain (`replaced_by_id`) + `rollbackEntry(id)`, 256 KiB budget cap,
 * expiry filtering, read-only `.hi0-private/MEMORY.md` mirror, legacy profile migration,
 * and Maka frozen hot-tier `<hi0_frozen_memory>` KV-cache snapshot.
 */

import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openManagedSqliteDb } from '../sqlite-world.js';
import { runInSqliteSavepoint } from '../sqlite-world-recovery.js';
import {
  evaluateMemoryProvenanceGate,
  type ProvenanceGateOptions,
  type SanitizedMemoryWritePayload,
} from './memory-provenance-gate.js';
import {
  MEMORY_STORE_SCHEMA_SQL,
  buildFrozenHotTierSnapshot,
  buildFtsFieldTokens,
  classifyLegacyArea,
  parseLegacyUserProfileBullets,
  renderReadOnlyMemoryMirror,
  rowToMemoryEntry,
  rowToPendingWrite,
  writeReadOnlyMemoryMirrorAtomic,
  type RawMemoryRow,
  type RawPendingRow,
} from './memory-snapshot-mirror.js';
import {
  FROZEN_SNAPSHOT_IDLE_REFRESH_MS,
  MAX_BODY_CHARS,
  MAX_MEMORY_BYTES,
  MAX_SUPPORT_QUOTE_CHARS,
  PRIVATE_MEMORY_MIRROR_REL_PATH,
  isEntryExpired,
  normalizeMemorySlug,
  type Hi0FrozenMemorySnapshot,
  type Hi0MemoryArea,
  type Hi0MemoryEntry,
  type Hi0MemoryMigrationResult,
  type Hi0MemoryRejectionCode,
  type Hi0MemoryWriteChannel,
  type Hi0MemoryWriteRequest,
  type Hi0OwnerMessageLookup,
  type Hi0PendingMemoryWrite,
  type Hi0SensitiveCategory,
} from './memory-types.js';

export interface Hi0MemoryStoreOptions {
  db?: DatabaseSync;
  dbPath?: string;
  privateStateRootDir?: string;
  mirrorPath?: string | null;
  now?: () => number;
}

export type MemoryWriteResult =
  | {
      ok: true;
      status: 'committed';
      entry: Hi0MemoryEntry;
      archivedPrevious: Hi0MemoryEntry | null;
      strippedHiddenChars: number;
    }
  | {
      ok: true;
      status: 'pending_approval';
      pending: Hi0PendingMemoryWrite;
      reason: string;
      strippedHiddenChars: number;
    }
  | {
      ok: false;
      status: 'rejected';
      code: Hi0MemoryRejectionCode;
      reason: string;
      matchedCategories?: Hi0SensitiveCategory[];
    };

export interface MemoryRollbackResult {
  ok: boolean;
  restored: Hi0MemoryEntry | null;
  archived: Hi0MemoryEntry | null;
  reason?: string;
}

export interface MemoryFtsHit {
  entry: Hi0MemoryEntry;
  rank: number;
}

export class Hi0MemoryStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly mirrorPath: string | null;
  private readonly nowFn: () => number;

  private cachedSnapshot: Hi0FrozenMemorySnapshot | null = null;
  private lastSnapshotInteractionAt: number | null = null;

  constructor(options: Hi0MemoryStoreOptions = {}) {
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = openManagedSqliteDb(options.dbPath ?? ':memory:');
      this.ownsDb = true;
    }
    this.mirrorPath =
      options.mirrorPath !== undefined
        ? options.mirrorPath
        : options.privateStateRootDir
          ? join(resolve(options.privateStateRootDir), PRIVATE_MEMORY_MIRROR_REL_PATH)
          : null;
    this.nowFn = options.now ?? (() => Date.now());
    this.db.exec(MEMORY_STORE_SCHEMA_SQL);
  }

  getVersion(): number {
    const row = this.db.prepare(`SELECT value FROM hi0_memory_meta WHERE key = 'version'`).get() as
      | { value?: string }
      | undefined;
    const parsed = Number(row?.value ?? '0');
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private bumpVersion(): number {
    const next = this.getVersion() + 1;
    this.db
      .prepare(`INSERT OR REPLACE INTO hi0_memory_meta (key, value) VALUES ('version', ?)`)
      .run(String(next));
    return next;
  }

  private indexEntryFts(entry: Hi0MemoryEntry): void {
    this.db.prepare(`DELETE FROM hi0_memories_fts WHERE entry_id = ?`).run(entry.id);
    this.db
      .prepare(
        `INSERT INTO hi0_memories_fts (entry_id, area, slug_terms, body_terms, quote_terms)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.area,
        buildFtsFieldTokens(entry.slug),
        buildFtsFieldTokens(entry.body),
        buildFtsFieldTokens(entry.supportQuote),
      );
  }

  private removeEntryFts(entryId: string): void {
    this.db.prepare(`DELETE FROM hi0_memories_fts WHERE entry_id = ?`).run(entryId);
  }

  getActiveSerializedBytes(nowMs: number = this.nowFn()): number {
    const entries = this.listActiveEntries({ includeExpired: false, nowMs });
    return Buffer.byteLength(renderReadOnlyMemoryMirror(entries), 'utf8');
  }

  private exportReadOnlyMirror(nowMs: number = this.nowFn()): void {
    if (!this.mirrorPath) return;
    writeReadOnlyMemoryMirrorAtomic(
      this.mirrorPath,
      this.listActiveEntries({ includeExpired: false, nowMs }),
      nowMs,
    );
  }

  private commitSanitizedPayload(
    payload: SanitizedMemoryWritePayload,
    nowMs: number,
  ):
    | { ok: true; entry: Hi0MemoryEntry; archivedPrevious: Hi0MemoryEntry | null }
    | { ok: false; code: Hi0MemoryRejectionCode; reason: string } {
    const activeEntries = this.listActiveEntries({ includeExpired: false, nowMs });
    const existingRow = this.db
      .prepare(`SELECT * FROM hi0_memories WHERE area = ? AND slug = ? AND status = 'active' LIMIT 1`)
      .get(payload.area, payload.slug) as unknown as RawMemoryRow | undefined;

    const newId = `mem_${randomUUID()}`;
    const candidate: Hi0MemoryEntry = {
      id: newId,
      area: payload.area,
      slug: payload.slug,
      body: payload.body,
      supportQuote: payload.supportQuote,
      sourceMessageId: payload.sourceMessageId,
      pinned: payload.pinned,
      sensitive: payload.sensitive,
      status: 'active',
      expiresAt: payload.expiresAt,
      replacedById: null,
      replacedBySlug: null,
      accessCount: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    const projected = [
      ...activeEntries.filter((e) => !existingRow || e.id !== existingRow.id),
      candidate,
    ];
    const projectedBytes = Buffer.byteLength(renderReadOnlyMemoryMirror(projected), 'utf8');
    if (projectedBytes > MAX_MEMORY_BYTES) {
      return {
        ok: false,
        code: 'MEMORY_BUDGET_EXCEEDED',
        reason: `Serialized active memory would reach ${projectedBytes} bytes (cap: ${MAX_MEMORY_BYTES} bytes).`,
      };
    }

    let archivedPrevious: Hi0MemoryEntry | null = null;
    runInSqliteSavepoint(this.db, 'hi0_mem_commit', () => {
      if (existingRow) {
        this.db
          .prepare(
            `UPDATE hi0_memories SET status = 'archived', replaced_by_id = ?, replaced_by_slug = ?, updated_at = ? WHERE id = ?`,
          )
          .run(newId, payload.slug, nowMs, existingRow.id);
        this.removeEntryFts(existingRow.id);
        archivedPrevious = {
          ...rowToMemoryEntry(existingRow),
          status: 'archived',
          replacedById: newId,
          replacedBySlug: payload.slug,
          updatedAt: nowMs,
        };
      }
      this.db
        .prepare(
          `INSERT INTO hi0_memories (
             id, area, slug, body, support_quote, source_message_id, pinned, sensitive,
             status, expires_at, replaced_by_id, replaced_by_slug, access_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, 0, ?, ?)`,
        )
        .run(
          candidate.id,
          candidate.area,
          candidate.slug,
          candidate.body,
          candidate.supportQuote,
          candidate.sourceMessageId,
          candidate.pinned ? 1 : 0,
          candidate.sensitive ? 1 : 0,
          candidate.expiresAt,
          candidate.createdAt,
          candidate.updatedAt,
        );
      this.indexEntryFts(candidate);
      this.bumpVersion();
    });

    this.exportReadOnlyMirror(nowMs);
    return { ok: true, entry: candidate, archivedPrevious };
  }

  writeMemory(
    request: Hi0MemoryWriteRequest,
    lookupMessage: Hi0OwnerMessageLookup,
    options?: ProvenanceGateOptions & { nowMs?: number },
  ): MemoryWriteResult {
    const nowMs = options?.nowMs ?? this.nowFn();
    const gate = evaluateMemoryProvenanceGate(request, lookupMessage, options);
    if (!gate.ok) {
      return {
        ok: false,
        status: 'rejected',
        code: gate.code,
        reason: gate.reason,
        ...(gate.matchedCategories ? { matchedCategories: gate.matchedCategories } : {}),
      };
    }

    if (gate.decision === 'pending_approval') {
      const pending: Hi0PendingMemoryWrite = {
        id: `mpend_${randomUUID()}`,
        area: gate.payload.area,
        slug: gate.payload.slug,
        body: gate.payload.body,
        supportQuote: gate.payload.supportQuote,
        sourceMessageId: gate.payload.sourceMessageId,
        pinned: gate.payload.pinned,
        sensitive: gate.payload.sensitive,
        expiresAt: gate.payload.expiresAt,
        channel: gate.payload.channel,
        reason: gate.reason,
        status: 'pending_approval',
        createdAt: nowMs,
        resolvedAt: null,
      };
      this.db
        .prepare(
          `INSERT INTO hi0_memory_pending (
             id, area, slug, body, support_quote, source_message_id, pinned, sensitive,
             expires_at, channel, reason, status, created_at, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, NULL)`,
        )
        .run(
          pending.id,
          pending.area,
          pending.slug,
          pending.body,
          pending.supportQuote,
          pending.sourceMessageId,
          pending.pinned ? 1 : 0,
          pending.sensitive ? 1 : 0,
          pending.expiresAt,
          pending.channel,
          pending.reason,
          pending.createdAt,
        );
      return {
        ok: true,
        status: 'pending_approval',
        pending,
        reason: gate.reason,
        strippedHiddenChars: gate.payload.strippedHiddenChars,
      };
    }

    const committed = this.commitSanitizedPayload(gate.payload, nowMs);
    if (!committed.ok) {
      return { ok: false, status: 'rejected', code: committed.code, reason: committed.reason };
    }
    return {
      ok: true,
      status: 'committed',
      entry: committed.entry,
      archivedPrevious: committed.archivedPrevious,
      strippedHiddenChars: gate.payload.strippedHiddenChars,
    };
  }

  listPendingWrites(status: Hi0PendingMemoryWrite['status'] = 'pending_approval'): Hi0PendingMemoryWrite[] {
    const rows = this.db
      .prepare(`SELECT * FROM hi0_memory_pending WHERE status = ? ORDER BY created_at DESC`)
      .all(status) as unknown as RawPendingRow[];
    return rows.map(rowToPendingWrite);
  }

  approvePendingWrite(pendingId: string, nowMs: number = this.nowFn()): MemoryWriteResult {
    const row = this.db
      .prepare(`SELECT * FROM hi0_memory_pending WHERE id = ? AND status = 'pending_approval'`)
      .get(pendingId) as unknown as RawPendingRow | undefined;
    if (!row) {
      return {
        ok: false,
        status: 'rejected',
        code: 'PROVENANCE_REJECTED_INVALID_PAYLOAD',
        reason: `Pending memory write "${pendingId}" not found or already resolved.`,
      };
    }
    const committed = this.commitSanitizedPayload(
      {
        area: row.area as Hi0MemoryArea,
        slug: row.slug,
        body: row.body,
        supportQuote: row.support_quote,
        sourceMessageId: row.source_message_id,
        pinned: row.pinned === 1,
        sensitive: row.sensitive === 1,
        expiresAt: row.expires_at,
        channel: row.channel as Hi0MemoryWriteChannel,
        strippedHiddenChars: 0,
      },
      nowMs,
    );
    if (!committed.ok) {
      return { ok: false, status: 'rejected', code: committed.code, reason: committed.reason };
    }
    this.db
      .prepare(`UPDATE hi0_memory_pending SET status = 'approved', resolved_at = ? WHERE id = ?`)
      .run(nowMs, pendingId);
    return {
      ok: true,
      status: 'committed',
      entry: committed.entry,
      archivedPrevious: committed.archivedPrevious,
      strippedHiddenChars: 0,
    };
  }

  rejectPendingWrite(pendingId: string, nowMs: number = this.nowFn()): boolean {
    const info = this.db
      .prepare(
        `UPDATE hi0_memory_pending SET status = 'rejected', resolved_at = ?
         WHERE id = ? AND status = 'pending_approval'`,
      )
      .run(nowMs, pendingId);
    return Number(info.changes) > 0;
  }

  rollbackEntry(entryId: string, nowMs: number = this.nowFn()): MemoryRollbackResult {
    const targetRow = this.db.prepare(`SELECT * FROM hi0_memories WHERE id = ?`).get(entryId) as
      | RawMemoryRow
      | undefined;
    if (!targetRow) {
      return { ok: false, restored: null, archived: null, reason: `Entry "${entryId}" not found.` };
    }

    let toArchive: RawMemoryRow | undefined;
    let toRestore: RawMemoryRow | undefined;
    if (targetRow.status === 'active') {
      toArchive = targetRow;
      toRestore = this.db
        .prepare(
          `SELECT * FROM hi0_memories WHERE replaced_by_id = ? AND status = 'archived' ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(targetRow.id) as unknown as RawMemoryRow | undefined;
      if (!toRestore) {
        return {
          ok: false,
          restored: null,
          archived: null,
          reason: `No archived predecessor found for active entry "${entryId}".`,
        };
      }
    } else {
      toRestore = targetRow;
      toArchive = this.db
        .prepare(`SELECT * FROM hi0_memories WHERE area = ? AND slug = ? AND status = 'active' LIMIT 1`)
        .get(targetRow.area, targetRow.slug) as unknown as RawMemoryRow | undefined;
    }

    let restoredEntry: Hi0MemoryEntry | null = null;
    let archivedEntry: Hi0MemoryEntry | null = null;
    runInSqliteSavepoint(this.db, 'hi0_mem_rollback', () => {
      if (toArchive) {
        this.db
          .prepare(
            `UPDATE hi0_memories SET status = 'archived', replaced_by_id = ?, replaced_by_slug = ?, updated_at = ? WHERE id = ?`,
          )
          .run(toRestore!.id, toRestore!.slug, nowMs, toArchive.id);
        this.removeEntryFts(toArchive.id);
        archivedEntry = {
          ...rowToMemoryEntry(toArchive),
          status: 'archived',
          replacedById: toRestore!.id,
          replacedBySlug: toRestore!.slug,
          updatedAt: nowMs,
        };
      }
      this.db
        .prepare(
          `UPDATE hi0_memories SET status = 'active', replaced_by_id = NULL, replaced_by_slug = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(nowMs, toRestore!.id);
      restoredEntry = {
        ...rowToMemoryEntry(toRestore!),
        status: 'active',
        replacedById: null,
        replacedBySlug: null,
        updatedAt: nowMs,
      };
      this.indexEntryFts(restoredEntry);
      this.bumpVersion();
    });

    this.exportReadOnlyMirror(nowMs);
    return { ok: true, restored: restoredEntry, archived: archivedEntry };
  }

  getEntryById(entryId: string): Hi0MemoryEntry | null {
    const row = this.db.prepare(`SELECT * FROM hi0_memories WHERE id = ?`).get(entryId) as
      | RawMemoryRow
      | undefined;
    return row ? rowToMemoryEntry(row) : null;
  }

  getActiveEntry(area: Hi0MemoryArea, slug: string, nowMs: number = this.nowFn()): Hi0MemoryEntry | null {
    const row = this.db
      .prepare(`SELECT * FROM hi0_memories WHERE area = ? AND slug = ? AND status = 'active' LIMIT 1`)
      .get(area, normalizeMemorySlug(slug)) as unknown as RawMemoryRow | undefined;
    if (!row) return null;
    const entry = rowToMemoryEntry(row);
    return isEntryExpired(entry.expiresAt, nowMs) ? null : entry;
  }

  listActiveEntries(options?: {
    area?: Hi0MemoryArea;
    includeExpired?: boolean;
    nowMs?: number;
  }): Hi0MemoryEntry[] {
    const nowMs = options?.nowMs ?? this.nowFn();
    const rows = (
      options?.area
        ? this.db
            .prepare(`SELECT * FROM hi0_memories WHERE status = 'active' AND area = ? ORDER BY pinned DESC, updated_at DESC`)
            .all(options.area)
        : this.db
            .prepare(`SELECT * FROM hi0_memories WHERE status = 'active' ORDER BY pinned DESC, updated_at DESC`)
            .all()
    ) as unknown as RawMemoryRow[];
    const mapped = rows.map(rowToMemoryEntry);
    return options?.includeExpired ? mapped : mapped.filter((e) => !isEntryExpired(e.expiresAt, nowMs));
  }

  getArchiveChain(area: Hi0MemoryArea, slug: string): Hi0MemoryEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM hi0_memories WHERE area = ? AND slug = ? ORDER BY updated_at DESC, created_at DESC`)
      .all(area, normalizeMemorySlug(slug)) as unknown as RawMemoryRow[];
    return rows.map(rowToMemoryEntry);
  }

  recordAccess(entryIds: readonly string[]): void {
    if (entryIds.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE hi0_memories SET access_count = access_count + 1 WHERE id = ? AND status = 'active'`,
    );
    for (const id of entryIds) stmt.run(id);
  }

  searchFts(ftsMatchQuery: string, limit: number, nowMs: number = this.nowFn()): MemoryFtsHit[] {
    const cleanQuery = ftsMatchQuery.trim();
    if (!cleanQuery || limit <= 0) return [];
    let rows: Array<RawMemoryRow & { bm25_rank: number }>;
    try {
      rows = this.db
        .prepare(
          `SELECT m.*, bm25(hi0_memories_fts, 0.0, 0.0, 2.0, 1.0, 0.8) AS bm25_rank
           FROM hi0_memories_fts
           INNER JOIN hi0_memories m ON m.id = hi0_memories_fts.entry_id
           WHERE hi0_memories_fts MATCH ? AND m.status = 'active'
           ORDER BY bm25_rank ASC, m.updated_at DESC
           LIMIT ?`,
        )
        .all(cleanQuery, Math.max(limit * 2, 20)) as unknown as Array<
        RawMemoryRow & { bm25_rank: number }
      >;
    } catch {
      return [];
    }

    const hits: MemoryFtsHit[] = [];
    for (const row of rows) {
      const entry = rowToMemoryEntry(row);
      if (isEntryExpired(entry.expiresAt, nowMs)) continue;
      hits.push({ entry, rank: row.bm25_rank });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  migrateLegacyUserProfile(
    legacyMarkdownPath: string,
    ownerSourceMessageId = 'legacy-user-profile-migration',
  ): Hi0MemoryMigrationResult {
    const { resolvedPath, bullets } = parseLegacyUserProfileBullets(legacyMarkdownPath);
    if (bullets.length === 0) {
      return { importedCount: 0, skippedCount: 0, entries: [], legacyPath: resolvedPath };
    }
    const existingBodies = new Set(
      this.listActiveEntries({ includeExpired: true }).map((e) => e.body.trim().toLowerCase()),
    );
    const imported: Hi0MemoryEntry[] = [];
    let skippedCount = 0;
    const nowMs = this.nowFn();

    bullets.forEach((fact, idx) => {
      if (existingBodies.has(fact.toLowerCase())) {
        skippedCount += 1;
        return;
      }
      const slugBase = normalizeMemorySlug(fact.slice(0, 48)) || `entry-${idx + 1}`;
      const res = this.commitSanitizedPayload(
        {
          area: classifyLegacyArea(fact),
          slug: normalizeMemorySlug(`legacy-${idx + 1}-${slugBase}`),
          body: fact.slice(0, MAX_BODY_CHARS),
          supportQuote: fact.slice(0, MAX_SUPPORT_QUOTE_CHARS),
          sourceMessageId: ownerSourceMessageId,
          pinned: true,
          sensitive: false,
          expiresAt: null,
          channel: 'settings',
          strippedHiddenChars: 0,
        },
        nowMs + idx + 1,
      );
      if (res.ok) {
        imported.push(res.entry);
        existingBodies.add(fact.toLowerCase());
      } else {
        skippedCount += 1;
      }
    });

    return { importedCount: imported.length, skippedCount, entries: imported, legacyPath: resolvedPath };
  }

  getFrozenHotTierSnapshot(options?: {
    compactionEpoch?: number;
    nowMs?: number;
    forceRefresh?: boolean;
  }): Hi0FrozenMemorySnapshot {
    const nowMs = options?.nowMs ?? this.nowFn();
    const compactionEpoch = options?.compactionEpoch ?? 0;
    const currentVersion = this.getVersion();
    const idleMs =
      this.lastSnapshotInteractionAt !== null ? nowMs - this.lastSnapshotInteractionAt : 0;

    const shouldRefresh =
      !this.cachedSnapshot ||
      options?.forceRefresh === true ||
      this.cachedSnapshot.version !== currentVersion ||
      this.cachedSnapshot.compactionEpoch !== compactionEpoch ||
      idleMs >= FROZEN_SNAPSHOT_IDLE_REFRESH_MS;

    this.lastSnapshotInteractionAt = nowMs;
    if (!shouldRefresh && this.cachedSnapshot) {
      return this.cachedSnapshot;
    }

    this.cachedSnapshot = buildFrozenHotTierSnapshot({
      activeEntries: this.listActiveEntries({ includeExpired: false, nowMs }),
      version: currentVersion,
      compactionEpoch,
      nowMs,
    });
    return this.cachedSnapshot;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

export { renderReadOnlyMemoryMirror };
