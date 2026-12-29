import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOC_DEPTH = 32;
const MAX_PATH_BYTES = 1000;
const MAX_SEGMENTS = 16;
const MAX_DOCS_PER_ARTIFACT = 10_000;
const MAX_DB_BYTES = 128 * 1024 * 1024;
const MAX_QUERY_LIMIT = 1_000;
const MAX_QUERY_FILTERS = 10;
const MAX_IN_VALUES = 30;
const MAX_OPEN_ARTIFACT_DB_HANDLES = 32;

const VALID_SEGMENT_RE = /^[A-Za-z0-9_.~:@+-]{1,200}$/;

export class ArtifactDbError extends Error {
  readonly code:
    | 'invalid_argument'
    | 'quota_exceeded'
    | 'not_found'
    | 'aborted'
    | 'unavailable';

  constructor(code: ArtifactDbError['code'], message: string) {
    super(message);
    this.name = 'ArtifactDbError';
    this.code = code;
  }
}

export interface ArtifactDbDoc {
  path: string;
  id: string;
  data: Record<string, unknown>;
  version: number;
  updatedAt: number;
}

type ArtifactDbFilterOp =
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'in'
  | 'not-in'
  | 'array-contains';

export interface ArtifactDbFilter {
  field: string;
  op: ArtifactDbFilterOp;
  value: unknown;
}

export interface ArtifactDbQuery {
  collection: string;
  where?: ArtifactDbFilter[];
  orderBy?: string;
  desc?: boolean;
  limit?: number;
  startAfter?: string;
}

export type ArtifactDbBatchOp =
  | { op: 'set'; path: string; data: Record<string, unknown>; ifVersion?: number }
  | { op: 'update'; path: string; data: Record<string, unknown>; ifVersion?: number }
  | { op: 'delete'; path: string; ifVersion?: number };

export interface ArtifactDbTxReadCheck {
  path: string;
  exists: boolean;
  version?: number;
}

export interface ArtifactDbStats {
  docs: number;
  bytes: number;
  maxDocs: number;
  maxBytes: number;
}

function checkDbPath(rawPath: string, expectDoc: boolean): string[] {
  const path = rawPath.trim().replace(/^\/+|\/+$/g, '');
  if (!path || Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES) {
    throw new ArtifactDbError('invalid_argument', `Invalid db path: "${rawPath}".`);
  }
  const segs = path.split('/');
  if (segs.length === 0 || segs.length > MAX_SEGMENTS) {
    throw new ArtifactDbError('invalid_argument', `Path must have 1..${MAX_SEGMENTS} segments.`);
  }
  for (const s of segs) {
    if (!VALID_SEGMENT_RE.test(s) || s === '.' || s === '..') {
      throw new ArtifactDbError('invalid_argument', `Invalid path segment: "${s}".`);
    }
  }
  if (expectDoc && segs.length % 2 !== 0) {
    throw new ArtifactDbError(
      'invalid_argument',
      `Document path "${path}" must have an even number of segments (collection/docId).`,
    );
  }
  if (!expectDoc && segs.length % 2 === 0) {
    throw new ArtifactDbError(
      'invalid_argument',
      `Collection path "${path}" must have an odd number of segments.`,
    );
  }
  return segs;
}

function validateJsonDepth(val: unknown, depth = 0): void {
  if (depth > MAX_DOC_DEPTH) {
    throw new ArtifactDbError('invalid_argument', `Document exceeds max depth (${MAX_DOC_DEPTH}).`);
  }
  if (Array.isArray(val)) {
    for (const item of val) validateJsonDepth(item, depth + 1);
  } else if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new ArtifactDbError('invalid_argument', `Forbidden key "${k}" in document.`);
      }
      validateJsonDepth(v, depth + 1);
    }
  }
}

function isSentinel(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function applyFieldTransform(
  existing: unknown,
  incoming: unknown,
  nowMs: number,
  allowDelete: boolean,
): { deleted?: boolean; value: unknown } {
  if (isSentinel(incoming)) {
    if (incoming.__delete__ === true || incoming.__hi0Op === 'deleteField') {
      if (!allowDelete) {
        throw new ArtifactDbError('invalid_argument', 'deleteField sentinel is only allowed in update().');
      }
      return { deleted: true, value: undefined };
    }
    if (incoming.__hi0Op === 'serverTimestamp') {
      return { value: nowMs };
    }
    if (incoming.__hi0Op === 'increment') {
      const delta = Number(incoming.delta ?? 0);
      const base = typeof existing === 'number' && Number.isFinite(existing) ? existing : 0;
      return { value: base + (Number.isFinite(delta) ? delta : 0) };
    }
    if (incoming.__hi0Op === 'arrayUnion' && Array.isArray(incoming.elements)) {
      const baseArr = Array.isArray(existing) ? existing.slice() : [];
      const seen = new Set(baseArr.map((x) => JSON.stringify(x)));
      for (const el of incoming.elements) {
        const key = JSON.stringify(el);
        if (!seen.has(key)) {
          seen.add(key);
          baseArr.push(el);
        }
      }
      return { value: baseArr };
    }
    if (incoming.__hi0Op === 'arrayRemove' && Array.isArray(incoming.elements)) {
      const removeSet = new Set(incoming.elements.map((x) => JSON.stringify(x)));
      const baseArr = Array.isArray(existing) ? existing : [];
      return { value: baseArr.filter((x) => !removeSet.has(JSON.stringify(x))) };
    }

    // Recurse on nested objects
    const target: Record<string, unknown> =
      allowDelete && isSentinel(existing) ? { ...existing } : {};
    for (const [k, v] of Object.entries(incoming)) {
      const res = applyFieldTransform(target[k], v, nowMs, allowDelete);
      if (res.deleted) {
        delete target[k];
      } else {
        target[k] = res.value;
      }
    }
    return { value: target };
  }
  return { value: incoming };
}

function getNestedField(obj: Record<string, unknown>, fieldPath: string): unknown {
  const parts = fieldPath.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function valueKindRank(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 2;
  if (typeof v === 'string') return 3;
  if (Array.isArray(v)) return 4;
  return 5;
}

function compareValues(a: unknown, b: unknown): number {
  const ra = valueKindRank(a);
  const rb = valueKindRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1) return Number(a) - Number(b);
  if (ra === 2) return (a as number) - (b as number);
  if (ra === 3) return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0;
  const ja = JSON.stringify(a);
  const jb = JSON.stringify(b);
  return ja < jb ? -1 : ja > jb ? 1 : 0;
}

function matchesFilter(doc: ArtifactDbDoc, filter: ArtifactDbFilter): boolean {
  const actual = filter.field === '__id__' ? doc.id : getNestedField(doc.data, filter.field);
  switch (filter.op) {
    case '==':
      return compareValues(actual, filter.value) === 0;
    case '!=':
      return compareValues(actual, filter.value) !== 0;
    case '<':
      return actual !== undefined && compareValues(actual, filter.value) < 0;
    case '<=':
      return actual !== undefined && compareValues(actual, filter.value) <= 0;
    case '>':
      return actual !== undefined && compareValues(actual, filter.value) > 0;
    case '>=':
      return actual !== undefined && compareValues(actual, filter.value) >= 0;
    case 'in':
      return (
        Array.isArray(filter.value) &&
        filter.value.slice(0, MAX_IN_VALUES).some((v) => compareValues(actual, v) === 0)
      );
    case 'not-in':
      return (
        Array.isArray(filter.value) &&
        !filter.value.slice(0, MAX_IN_VALUES).some((v) => compareValues(actual, v) === 0)
      );
    case 'array-contains':
      return (
        Array.isArray(actual) &&
        actual.some((el) => compareValues(el, filter.value) === 0)
      );
    default:
      throw new ArtifactDbError('invalid_argument', `Unsupported filter operator: "${String(filter.op)}".`);
  }
}

export class ArtifactDbManager {
  private readonly getArtifactDir: (id: string) => string | null;
  private readonly handles = new Map<string, { dbPath: string; db: DatabaseSync }>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly revisions = new Map<string, number>();

  constructor(getArtifactDir: (id: string) => string | null) {
    this.getArtifactDir = getArtifactDir;
  }

  getRevision(artifactId: string): number {
    return this.revisions.get(artifactId) ?? 0;
  }

  subscribe(artifactId: string, fn: () => void): () => void {
    let set = this.listeners.get(artifactId);
    if (!set) {
      set = new Set();
      this.listeners.set(artifactId, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) {
        this.listeners.delete(artifactId);
      }
    };
  }

  private notifyChange(artifactId: string): void {
    this.revisions.set(artifactId, (this.revisions.get(artifactId) ?? 0) + 1);
    const set = this.listeners.get(artifactId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn();
      } catch {
        // Ignore subscriber error
      }
    }
  }

  private getDbPath(artifactId: string): string {
    const dir = this.getArtifactDir(artifactId);
    if (!dir) {
      throw new ArtifactDbError('unavailable', `Artifact "${artifactId}" directory unavailable.`);
    }
    return join(dir, 'data.db');
  }

  private open(artifactId: string, createIfMissing: boolean): DatabaseSync | null {
    const dbPath = this.getDbPath(artifactId);
    const existing = this.handles.get(artifactId);
    if (existing) {
      if (existing.dbPath === dbPath && existsSync(dbPath)) {
        // Refresh LRU position
        this.handles.delete(artifactId);
        this.handles.set(artifactId, existing);
        return existing.db;
      }
      try {
        existing.db.close();
      } catch {
        // Ignore
      }
      this.handles.delete(artifactId);
    }
    if (!createIfMissing && !existsSync(dbPath)) {
      return null;
    }
    if (this.handles.size >= MAX_OPEN_ARTIFACT_DB_HANDLES) {
      const oldestId = this.handles.keys().next().value;
      if (oldestId !== undefined) {
        this.closeArtifact(oldestId);
      }
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS docs (
        path TEXT PRIMARY KEY,
        collection TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        data TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_docs_collection ON docs(collection);
    `);
    this.handles.set(artifactId, { dbPath, db });
    return db;
  }

  closeArtifact(artifactId: string): void {
    const existing = this.handles.get(artifactId);
    if (existing) {
      try {
        existing.db.close();
      } catch {
        // Ignore
      }
      this.handles.delete(artifactId);
    }
  }

  closeAll(): void {
    for (const id of Array.from(this.handles.keys())) {
      this.closeArtifact(id);
    }
  }

  clearArtifact(artifactId: string): void {
    this.closeArtifact(artifactId);
    const dir = this.getArtifactDir(artifactId);
    if (!dir) return;
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(join(dir, `data.db${suffix}`), { force: true });
    }
    this.notifyChange(artifactId);
  }

  stats(artifactId: string): ArtifactDbStats {
    const db = this.open(artifactId, false);
    if (!db) {
      return { docs: 0, bytes: 0, maxDocs: MAX_DOCS_PER_ARTIFACT, maxBytes: MAX_DB_BYTES };
    }
    const row = db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total FROM docs')
      .get() as { cnt?: number; total?: number } | undefined;
    return {
      docs: Number(row?.cnt ?? 0),
      bytes: Number(row?.total ?? 0),
      maxDocs: MAX_DOCS_PER_ARTIFACT,
      maxBytes: MAX_DB_BYTES,
    };
  }

  get(artifactId: string, rawPath: string): ArtifactDbDoc | null {
    const segs = checkDbPath(rawPath, true);
    const normPath = segs.join('/');
    const db = this.open(artifactId, false);
    if (!db) return null;
    const row = db
      .prepare('SELECT path, doc_id, data, version, updated_at FROM docs WHERE path = ?')
      .get(normPath) as
      | { path: string; doc_id: string; data: string; version: number; updated_at: number }
      | undefined;
    if (!row) return null;
    return {
      path: row.path,
      id: row.doc_id,
      data: JSON.parse(row.data) as Record<string, unknown>,
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
    };
  }

  listAll(artifactId: string, limit = 500): ArtifactDbDoc[] {
    const db = this.open(artifactId, false);
    if (!db) return [];
    const safeLimit = Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.floor(limit)));
    const rows = db
      .prepare('SELECT path, doc_id, data, version, updated_at FROM docs ORDER BY path ASC LIMIT ?')
      .all(safeLimit) as Array<{
      path: string;
      doc_id: string;
      data: string;
      version: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      path: r.path,
      id: r.doc_id,
      data: JSON.parse(r.data) as Record<string, unknown>,
      version: Number(r.version),
      updatedAt: Number(r.updated_at),
    }));
  }

  query(artifactId: string, q: ArtifactDbQuery): { docs: ArtifactDbDoc[]; nextCursor?: string } {
    const segs = checkDbPath(q.collection, false);
    const col = segs.join('/');
    const filters = q.where ?? [];
    if (filters.length > MAX_QUERY_FILTERS) {
      throw new ArtifactDbError('invalid_argument', `At most ${MAX_QUERY_FILTERS} where filters allowed.`);
    }
    const db = this.open(artifactId, false);
    if (!db) return { docs: [] };

    const rows = db
      .prepare('SELECT path, doc_id, data, version, updated_at FROM docs WHERE collection = ?')
      .all(col) as Array<{
      path: string;
      doc_id: string;
      data: string;
      version: number;
      updated_at: number;
    }>;

    let docs: ArtifactDbDoc[] = rows.map((r) => ({
      path: r.path,
      id: r.doc_id,
      data: JSON.parse(r.data) as Record<string, unknown>,
      version: Number(r.version),
      updatedAt: Number(r.updated_at),
    }));

    for (const f of filters) {
      docs = docs.filter((d) => matchesFilter(d, f));
    }

    const orderField = q.orderBy?.trim();
    const dir = q.desc ? -1 : 1;
    docs.sort((a, b) => {
      if (orderField) {
        const av = orderField === '__id__' ? a.id : getNestedField(a.data, orderField);
        const bv = orderField === '__id__' ? b.id : getNestedField(b.data, orderField);
        const cmp = compareValues(av, bv);
        if (cmp !== 0) return cmp * dir;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    if (q.startAfter) {
      const idx = docs.findIndex((d) => d.path === q.startAfter || d.id === q.startAfter);
      if (idx >= 0) {
        docs = docs.slice(idx + 1);
      }
    }

    const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.floor(q.limit ?? MAX_QUERY_LIMIT)));
    const hasMore = docs.length > limit;
    const sliced = docs.slice(0, limit);
    return {
      docs: sliced,
      ...(hasMore && sliced.length > 0 ? { nextCursor: sliced[sliced.length - 1]!.path } : {}),
    };
  }

  count(artifactId: string, q: ArtifactDbQuery): number {
    const filters = q.where ?? [];
    if (filters.length === 0) {
      const segs = checkDbPath(q.collection, false);
      const col = segs.join('/');
      const db = this.open(artifactId, false);
      if (!db) return 0;
      const row = db
        .prepare('SELECT COUNT(*) AS cnt FROM docs WHERE collection = ?')
        .get(col) as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    return this.query(artifactId, { ...q, limit: MAX_DOCS_PER_ARTIFACT }).docs.length;
  }

  private writeSingleInTx(
    db: DatabaseSync,
    op: ArtifactDbBatchOp,
    nowMs: number,
    runningTotals?: { cnt: number; total: number },
  ): ArtifactDbDoc | null {
    const segs = checkDbPath(op.path, true);
    const normPath = segs.join('/');
    const col = segs.slice(0, -1).join('/');
    const docId = segs[segs.length - 1]!;

    const existingRow = db
      .prepare('SELECT data, bytes, version FROM docs WHERE path = ?')
      .get(normPath) as { data: string; bytes: number; version: number } | undefined;

    if (op.ifVersion !== undefined) {
      const actualVer = existingRow ? Number(existingRow.version) : 0;
      if (actualVer !== op.ifVersion) {
        throw new ArtifactDbError(
          'aborted',
          `Version mismatch on "${normPath}": expected v${op.ifVersion}, got v${actualVer}.`,
        );
      }
    }

    if (op.op === 'delete') {
      db.prepare('DELETE FROM docs WHERE path = ?').run(normPath);
      if (runningTotals && existingRow) {
        runningTotals.cnt = Math.max(0, runningTotals.cnt - 1);
        runningTotals.total = Math.max(0, runningTotals.total - Number(existingRow.bytes));
      }
      return null;
    }

    if (!op.data || typeof op.data !== 'object' || Array.isArray(op.data)) {
      throw new ArtifactDbError('invalid_argument', 'Document payload must be a JSON object.');
    }
    validateJsonDepth(op.data);

    let nextObj: Record<string, unknown>;
    if (op.op === 'update') {
      if (!existingRow) {
        throw new ArtifactDbError('not_found', `Document "${normPath}" does not exist for update.`);
      }
      const prevData = JSON.parse(existingRow.data) as Record<string, unknown>;
      nextObj = applyFieldTransform(prevData, op.data, nowMs, true).value as Record<string, unknown>;
    } else {
      nextObj = applyFieldTransform(undefined, op.data, nowMs, false).value as Record<string, unknown>;
    }

    const encoded = JSON.stringify(nextObj);
    const bytes = Buffer.byteLength(encoded, 'utf8');
    if (bytes > MAX_DOC_BYTES) {
      throw new ArtifactDbError(
        'quota_exceeded',
        `Document "${normPath}" (${bytes} B) exceeds ${MAX_DOC_BYTES >> 10} KiB limit.`,
      );
    }

    const totals =
      runningTotals ??
      ((db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total FROM docs')
        .get() as { cnt?: number; total?: number }) ?? { cnt: 0, total: 0 });
    const prevBytes = existingRow ? Number(existingRow.bytes) : 0;
    const nextCount = Number(totals.cnt ?? 0) + (existingRow ? 0 : 1);
    const nextTotalBytes = Number(totals.total ?? 0) - prevBytes + bytes;

    if (!existingRow && nextCount > MAX_DOCS_PER_ARTIFACT) {
      throw new ArtifactDbError(
        'quota_exceeded',
        `Artifact DB exceeds maximum ${MAX_DOCS_PER_ARTIFACT} documents.`,
      );
    }
    if (bytes > prevBytes && nextTotalBytes > MAX_DB_BYTES) {
      throw new ArtifactDbError(
        'quota_exceeded',
        `Artifact DB exceeds maximum ${MAX_DB_BYTES >> 20} MiB.`,
      );
    }

    const nextVersion = existingRow ? Number(existingRow.version) + 1 : 1;
    db.prepare(
      `INSERT INTO docs (path, collection, doc_id, data, bytes, version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         data = excluded.data,
         bytes = excluded.bytes,
         version = excluded.version,
         updated_at = excluded.updated_at`,
    ).run(normPath, col, docId, encoded, bytes, nextVersion, nowMs);

    if (runningTotals) {
      runningTotals.cnt = nextCount;
      runningTotals.total = nextTotalBytes;
    }

    return {
      path: normPath,
      id: docId,
      data: nextObj,
      version: nextVersion,
      updatedAt: nowMs,
    };
  }

  set(
    artifactId: string,
    rawPath: string,
    data: Record<string, unknown>,
    ifVersion?: number,
  ): ArtifactDbDoc {
    const db = this.open(artifactId, true)!;
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const doc = this.writeSingleInTx(db, { op: 'set', path: rawPath, data, ifVersion }, now)!;
      db.exec('COMMIT');
      this.notifyChange(artifactId);
      return doc;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  add(artifactId: string, rawCollection: string, data: Record<string, unknown>): ArtifactDbDoc {
    const segs = checkDbPath(rawCollection, false);
    const newId = randomBytes(10).toString('hex');
    return this.set(artifactId, `${segs.join('/')}/${newId}`, data);
  }

  update(
    artifactId: string,
    rawPath: string,
    data: Record<string, unknown>,
    ifVersion?: number,
  ): ArtifactDbDoc {
    const db = this.open(artifactId, true)!;
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const doc = this.writeSingleInTx(db, { op: 'update', path: rawPath, data, ifVersion }, now)!;
      db.exec('COMMIT');
      this.notifyChange(artifactId);
      return doc;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore
      }
      throw err;
    }
  }

  delete(artifactId: string, rawPath: string, ifVersion?: number): { deleted: boolean } {
    const segs = checkDbPath(rawPath, true);
    const normPath = segs.join('/');
    const db = this.open(artifactId, false);
    if (!db) return { deleted: false };
    const existing = this.get(artifactId, normPath);
    if (!existing && ifVersion === undefined) return { deleted: false };
    db.exec('BEGIN IMMEDIATE');
    try {
      this.writeSingleInTx(db, { op: 'delete', path: normPath, ifVersion }, Date.now());
      db.exec('COMMIT');
      this.notifyChange(artifactId);
      return { deleted: Boolean(existing) };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore
      }
      throw err;
    }
  }

  batch(
    artifactId: string,
    ops: readonly ArtifactDbBatchOp[],
    readChecks?: readonly ArtifactDbTxReadCheck[],
  ): { written: number } {
    if (ops.length > 200) {
      throw new ArtifactDbError('invalid_argument', 'Batch exceeds 200 operations.');
    }
    const db = this.open(artifactId, true)!;
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (readChecks && readChecks.length > 0) {
        for (const check of readChecks) {
          const segs = checkDbPath(check.path, true);
          const norm = segs.join('/');
          const row = db.prepare('SELECT version FROM docs WHERE path = ?').get(norm) as
            | { version: number }
            | undefined;
          if (check.exists) {
            if (!row || (check.version !== undefined && Number(row.version) !== check.version)) {
              throw new ArtifactDbError('aborted', `Transaction conflict on "${norm}".`);
            }
          } else if (row) {
            throw new ArtifactDbError('aborted', `Transaction conflict: "${norm}" now exists.`);
          }
        }
      }
      const initialTotals = db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total FROM docs')
        .get() as { cnt?: number; total?: number } | undefined;
      const runningTotals = {
        cnt: Number(initialTotals?.cnt ?? 0),
        total: Number(initialTotals?.total ?? 0),
      };
      for (const op of ops) {
        this.writeSingleInTx(db, op, now, runningTotals);
      }
      db.exec('COMMIT');
      this.notifyChange(artifactId);
      return { written: ops.length };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore
      }
      throw err;
    }
  }

  dumpSnapshot(artifactId: string): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const doc of this.listAll(artifactId, MAX_DOCS_PER_ARTIFACT)) {
      out[doc.path] = doc.data;
    }
    return out;
  }

  getDiskSizeBytes(artifactId: string): number {
    const dir = this.getArtifactDir(artifactId);
    if (!dir) return 0;
    const p = join(dir, 'data.db');
    try {
      return existsSync(p) ? statSync(p).size : 0;
    } catch {
      return 0;
    }
  }
}
