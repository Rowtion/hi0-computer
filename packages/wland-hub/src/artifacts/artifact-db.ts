import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  assertArtifactDbFilesSafeSync, checkArtifactDbFilesSafeAsync,
  resolveSafeArtifactDirAsync, resolveSafeArtifactDirSync,
} from './artifact-fs-guards.js';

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
const ADAPTIVE_INDEX_ROW_THRESHOLD = 250;
const MAX_ADAPTIVE_INDEXES_PER_ARTIFACT = 16;
const MAX_ADAPTIVE_INDEX_FIELDS = 4;
const ADAPTIVE_INDEX_PREFIX = 'idx_docs_expr_';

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

function validateFieldPath(fieldPath: unknown): string {
  if (typeof fieldPath !== 'string' || fieldPath.includes('\0')) {
    throw new ArtifactDbError('invalid_argument', `Invalid field path: "${String(fieldPath)}".`);
  }
  return fieldPath;
}

function toJson1Path(fieldPath: string): string {
  const parts = fieldPath.split('.');
  let out = '$';
  for (const part of parts) {
    out += `.${JSON.stringify(part)}`;
  }
  return out;
}

function toSqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function jsonKindRankSql(pathLit: string): string {
  return `CASE json_type(data, ${pathLit}) WHEN 'false' THEN 1 WHEN 'true' THEN 1 WHEN 'integer' THEN 2 WHEN 'real' THEN 2 WHEN 'text' THEN 3 WHEN 'array' THEN 4 WHEN 'object' THEN 5 ELSE 0 END`;
}

function adaptiveIndexName(jsonPaths: readonly string[]): string {
  const key = jsonPaths.join('\0');
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return `${ADAPTIVE_INDEX_PREFIX}${hash}`;
}

function valueKindRank(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 2;
  if (typeof v === 'string') return 3;
  if (Array.isArray(v)) return 4;
  return 5;
}

function compileJsonEqExpr(
  typeExpr: string,
  valExpr: string,
  value: unknown,
  params: SQLInputValue[],
): string {
  if (value === null || value === undefined) {
    return `(${typeExpr} IS NULL OR ${typeExpr} = 'null')`;
  }
  if (typeof value === 'boolean') {
    return `(${typeExpr} = '${value ? 'true' : 'false'}')`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '0';
    params.push(value);
    return `(${typeExpr} IN ('integer', 'real') AND ${valExpr} = ?)`;
  }
  if (typeof value === 'string') {
    params.push(value);
    return `(${typeExpr} = 'text' AND ${valExpr} = ?)`;
  }
  if (Array.isArray(value)) {
    params.push(JSON.stringify(value));
    return `(${typeExpr} = 'array' AND ${valExpr} = ?)`;
  }
  params.push(JSON.stringify(value));
  return `(${typeExpr} = 'object' AND ${valExpr} = ?)`;
}

function compileJsonNotEqExpr(
  typeExpr: string,
  valExpr: string,
  value: unknown,
  params: SQLInputValue[],
): string {
  if (value === null || value === undefined) {
    return `(${typeExpr} IS NOT NULL AND ${typeExpr} != 'null')`;
  }
  if (typeof value === 'boolean') {
    return `(${typeExpr} IS NULL OR ${typeExpr} != '${value ? 'true' : 'false'}')`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '1';
    params.push(value);
    return `(${typeExpr} IS NULL OR ${typeExpr} NOT IN ('integer', 'real') OR ${valExpr} != ?)`;
  }
  if (typeof value === 'string') {
    params.push(value);
    return `(${typeExpr} IS NULL OR ${typeExpr} != 'text' OR ${valExpr} != ?)`;
  }
  if (Array.isArray(value)) {
    params.push(JSON.stringify(value));
    return `(${typeExpr} IS NULL OR ${typeExpr} != 'array' OR ${valExpr} != ?)`;
  }
  params.push(JSON.stringify(value));
  return `(${typeExpr} IS NULL OR ${typeExpr} != 'object' OR ${valExpr} != ?)`;
}

function compileJsonInExpr(
  typeExpr: string,
  valExpr: string,
  values: readonly unknown[],
  params: SQLInputValue[],
): string {
  const capped = values.slice(0, MAX_IN_VALUES);
  if (capped.length === 0) return '0';

  let hasNull = false;
  let hasFalse = false;
  let hasTrue = false;
  const nums: number[] = [];
  const strs: string[] = [];
  const arrs: string[] = [];
  const objs: string[] = [];

  for (const v of capped) {
    if (v === null || v === undefined) {
      hasNull = true;
    } else if (typeof v === 'boolean') {
      if (v) hasTrue = true;
      else hasFalse = true;
    } else if (typeof v === 'number') {
      if (Number.isFinite(v)) nums.push(v);
    } else if (typeof v === 'string') {
      strs.push(v);
    } else if (Array.isArray(v)) {
      arrs.push(JSON.stringify(v));
    } else {
      objs.push(JSON.stringify(v));
    }
  }

  const branches: string[] = [];
  if (hasNull) {
    branches.push(`(${typeExpr} IS NULL OR ${typeExpr} = 'null')`);
  }
  if (hasFalse) {
    branches.push(`(${typeExpr} = 'false')`);
  }
  if (hasTrue) {
    branches.push(`(${typeExpr} = 'true')`);
  }
  if (nums.length > 0) {
    const placeholders = nums.map(() => '?').join(', ');
    params.push(...nums);
    branches.push(`(${typeExpr} IN ('integer', 'real') AND ${valExpr} IN (${placeholders}))`);
  }
  if (strs.length > 0) {
    const placeholders = strs.map(() => '?').join(', ');
    params.push(...strs);
    branches.push(`(${typeExpr} = 'text' AND ${valExpr} IN (${placeholders}))`);
  }
  if (arrs.length > 0) {
    const placeholders = arrs.map(() => '?').join(', ');
    params.push(...arrs);
    branches.push(`(${typeExpr} = 'array' AND ${valExpr} IN (${placeholders}))`);
  }
  if (objs.length > 0) {
    const placeholders = objs.map(() => '?').join(', ');
    params.push(...objs);
    branches.push(`(${typeExpr} = 'object' AND ${valExpr} IN (${placeholders}))`);
  }

  if (branches.length === 0) return '0';
  return branches.length === 1 ? branches[0]! : `(${branches.join(' OR ')})`;
}

function compileJsonRangeExpr(
  typeExpr: string,
  valExpr: string,
  op: '<' | '<=' | '>' | '>=',
  value: unknown,
  params: SQLInputValue[],
): string {
  const isLt = op === '<' || op === '<=';
  const inclusive = op === '<=' || op === '>=';

  if (value === null || value === undefined) {
    if (op === '<') return '0';
    if (op === '<=') return `(${typeExpr} = 'null')`;
    if (op === '>') return `(${typeExpr} IS NOT NULL AND ${typeExpr} != 'null')`;
    return `(${typeExpr} IS NOT NULL)`;
  }

  if (typeof value === 'boolean') {
    if (value === false) {
      if (op === '<') return `(${typeExpr} = 'null')`;
      if (op === '<=') return `(${typeExpr} IN ('null', 'false'))`;
      if (op === '>') return `(${typeExpr} IN ('true', 'integer', 'real', 'text', 'array', 'object'))`;
      return `(${typeExpr} IN ('false', 'true', 'integer', 'real', 'text', 'array', 'object'))`;
    }
    if (op === '<') return `(${typeExpr} IN ('null', 'false'))`;
    if (op === '<=') return `(${typeExpr} IN ('null', 'false', 'true'))`;
    if (op === '>') return `(${typeExpr} IN ('integer', 'real', 'text', 'array', 'object'))`;
    return `(${typeExpr} IN ('true', 'integer', 'real', 'text', 'array', 'object'))`;
  }

  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '0';
    if (!Number.isFinite(value)) {
      if (value > 0) {
        return isLt
          ? `(${typeExpr} IN ('null', 'false', 'true', 'integer', 'real'))`
          : `(${typeExpr} IN ('text', 'array', 'object'))`;
      }
      return isLt
        ? `(${typeExpr} IN ('null', 'false', 'true'))`
        : `(${typeExpr} IN ('integer', 'real', 'text', 'array', 'object'))`;
    }
    params.push(value);
    const otherTypes = isLt ? `'null', 'false', 'true'` : `'text', 'array', 'object'`;
    return `(${typeExpr} IN (${otherTypes}) OR (${typeExpr} IN ('integer', 'real') AND ${valExpr} ${op} ?))`;
  }

  if (typeof value === 'string') {
    params.push(value);
    const otherTypes = isLt
      ? `'null', 'false', 'true', 'integer', 'real'`
      : `'array', 'object'`;
    return `(${typeExpr} IN (${otherTypes}) OR (${typeExpr} = 'text' AND ${valExpr} ${op} ?))`;
  }

  if (Array.isArray(value)) {
    params.push(JSON.stringify(value));
    if (isLt) {
      return `(${typeExpr} IN ('null', 'false', 'true', 'integer', 'real', 'text') OR (${typeExpr} = 'array' AND ${valExpr} ${op} ?))`;
    }
    return `(${typeExpr} = 'object' OR (${typeExpr} = 'array' AND ${valExpr} ${op} ?))`;
  }

  params.push(JSON.stringify(value));
  if (isLt) {
    return `(${typeExpr} IN ('null', 'false', 'true', 'integer', 'real', 'text', 'array') OR (${typeExpr} = 'object' AND ${valExpr} ${op} ?))`;
  }
  return `(${typeExpr} = 'object' AND ${valExpr} ${inclusive ? '>=' : '>'} ?)`;
}

function compileIdFilterSql(filter: ArtifactDbFilter, params: SQLInputValue[]): string {
  const { op, value } = filter;
  switch (op) {
    case '==':
      if (typeof value !== 'string') return '0';
      params.push(value);
      return '(doc_id = ?)';
    case '!=':
      if (typeof value !== 'string') return '1';
      params.push(value);
      return '(doc_id != ?)';
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const vr = valueKindRank(value);
      const isLt = op === '<' || op === '<=';
      if (vr < 3) return isLt ? '0' : '1';
      if (vr > 3) return isLt ? '1' : '0';
      params.push(value as string);
      return `(doc_id ${op} ?)`;
    }
    case 'in': {
      if (!Array.isArray(value)) return '0';
      const strs = value.slice(0, MAX_IN_VALUES).filter((v): v is string => typeof v === 'string');
      if (strs.length === 0) return '0';
      params.push(...strs);
      return `(doc_id IN (${strs.map(() => '?').join(', ')}))`;
    }
    case 'not-in': {
      if (!Array.isArray(value)) return '0';
      const strs = value.slice(0, MAX_IN_VALUES).filter((v): v is string => typeof v === 'string');
      if (strs.length === 0) return '1';
      params.push(...strs);
      return `(doc_id NOT IN (${strs.map(() => '?').join(', ')}))`;
    }
    case 'array-contains':
      return '0';
    default:
      throw new ArtifactDbError('invalid_argument', `Unsupported filter operator: "${String(op)}".`);
  }
}

function compileFilterSql(filter: ArtifactDbFilter, params: SQLInputValue[]): string {
  const field = validateFieldPath(filter.field);
  if (field === '__id__') {
    return compileIdFilterSql(filter, params);
  }
  const pathLit = toSqlStringLiteral(toJson1Path(field));
  const typeExpr = `json_type(data, ${pathLit})`;
  const valExpr = `json_extract(data, ${pathLit})`;

  switch (filter.op) {
    case '==':
      return compileJsonEqExpr(typeExpr, valExpr, filter.value, params);
    case '!=':
      return compileJsonNotEqExpr(typeExpr, valExpr, filter.value, params);
    case '<':
    case '<=':
    case '>':
    case '>=':
      return compileJsonRangeExpr(typeExpr, valExpr, filter.op, filter.value, params);
    case 'in':
      if (!Array.isArray(filter.value)) return '0';
      return compileJsonInExpr(typeExpr, valExpr, filter.value, params);
    case 'not-in': {
      if (!Array.isArray(filter.value)) return '0';
      if (filter.value.length === 0) return '1';
      const inExpr = compileJsonInExpr(typeExpr, valExpr, filter.value, params);
      return `(NOT COALESCE(${inExpr}, 0))`;
    }
    case 'array-contains': {
      const elemMatch = compileJsonEqExpr('je.type', 'je.value', filter.value, params);
      return `(${typeExpr} = 'array' AND EXISTS (SELECT 1 FROM json_each(data, ${pathLit}) AS je WHERE ${elemMatch}))`;
    }
    default:
      throw new ArtifactDbError('invalid_argument', `Unsupported filter operator: "${String(filter.op)}".`);
  }
}

function collectAdaptiveIndexCandidates(
  filters: readonly ArtifactDbFilter[],
  orderField?: string,
): string[] {
  const priorityHigh: string[] = [];
  const priorityMed: string[] = [];
  for (const f of filters) {
    if (f.field === '__id__' || f.op === 'array-contains' || f.op === '!=' || f.op === 'not-in') {
      continue;
    }
    if (typeof f.field !== 'string' || f.field.length === 0 || f.field.includes('\0') || f.field.length > MAX_PATH_BYTES) {
      continue;
    }
    if (f.op === '==' || f.op === 'in') {
      priorityHigh.push(f.field);
    } else {
      priorityMed.push(f.field);
    }
  }
  if (
    orderField &&
    orderField !== '__id__' &&
    !orderField.includes('\0') &&
    orderField.length <= MAX_PATH_BYTES
  ) {
    priorityMed.push(orderField);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const field of [...priorityHigh, ...priorityMed]) {
    if (!seen.has(field)) {
      seen.add(field);
      out.push(field);
    }
  }
  return out;
}

export class ArtifactDbManager {
  private readonly getArtifactDir: (id: string) => string | null;
  private readonly getArtifactDirAsync?: (id: string) => Promise<string | null>;
  private readonly handles = new Map<
    string,
    { dbPath: string; db: DatabaseSync; adaptiveIndexes: Map<string, string> }
  >();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly revisions = new Map<string, number>();

  constructor(getArtifactDir: (id: string) => string | null, getArtifactDirAsync?: (id: string) => Promise<string | null>) {
    this.getArtifactDir = getArtifactDir;
    this.getArtifactDirAsync = getArtifactDirAsync;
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
    const safe = resolveSafeArtifactDirSync(this.getArtifactDir(artifactId));
    if (!safe) throw new ArtifactDbError('unavailable', `Artifact "${artifactId}" directory unavailable.`);
    return join(safe, 'data.db');
  }

  private open(artifactId: string, createIfMissing: boolean): DatabaseSync | null {
    const dbPath = this.getDbPath(artifactId);
    try {
      assertArtifactDbFilesSafeSync(dirname(dbPath));
    } catch {
      this.closeArtifact(artifactId);
      throw new ArtifactDbError('unavailable', 'Refusing symlink or directory for artifact database file.');
    }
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
      CREATE INDEX IF NOT EXISTS idx_docs_collection_doc_id ON docs(collection, doc_id);
    `);
    const adaptiveIndexes = new Map<string, string>();
    try {
      const existingIdxRows = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'docs' AND name LIKE '${ADAPTIVE_INDEX_PREFIX}%' ORDER BY name ASC`,
        )
        .all() as Array<{ name: string }>;
      for (const r of existingIdxRows) {
        adaptiveIndexes.set(r.name, r.name);
      }
    } catch {
      // Ignore metadata probe errors
    }
    this.handles.set(artifactId, { dbPath, db, adaptiveIndexes });
    return db;
  }

  private ensureAdaptiveIndexes(
    artifactId: string,
    db: DatabaseSync,
    collection: string,
    candidateFields: readonly string[],
  ): void {
    if (candidateFields.length === 0) return;
    const handle = this.handles.get(artifactId);
    if (!handle) return;

    const jsonPaths = candidateFields.slice(0, MAX_ADAPTIVE_INDEX_FIELDS).map((f) => toJson1Path(f));
    const indexName = adaptiveIndexName(jsonPaths);
    const key = jsonPaths.join('\0');

    if (handle.adaptiveIndexes.has(indexName)) {
      // Refresh LRU position
      handle.adaptiveIndexes.delete(indexName);
      handle.adaptiveIndexes.set(indexName, key);
      return;
    }

    try {
      const thresholdRow = db
        .prepare('SELECT 1 AS hit FROM docs WHERE collection = ? LIMIT 1 OFFSET ?')
        .get(collection, ADAPTIVE_INDEX_ROW_THRESHOLD - 1) as { hit?: number } | undefined;
      if (!thresholdRow) return;
    } catch {
      return;
    }

    try {
      while (handle.adaptiveIndexes.size >= MAX_ADAPTIVE_INDEXES_PER_ARTIFACT) {
        const oldestName = handle.adaptiveIndexes.keys().next().value;
        if (oldestName === undefined) break;
        handle.adaptiveIndexes.delete(oldestName);
        try {
          db.exec(`DROP INDEX IF EXISTS "${oldestName}"`);
        } catch {
          // Ignore eviction error
        }
      }
      const exprCols = jsonPaths
        .map((jp) => {
          const pathLit = toSqlStringLiteral(jp);
          return `json_type(data, ${pathLit}), json_extract(data, ${pathLit})`;
        })
        .join(', ');
      db.exec(
        `CREATE INDEX IF NOT EXISTS "${indexName}" ON docs(collection, ${exprCols}, doc_id)`,
      );
      handle.adaptiveIndexes.set(indexName, key);
    } catch {
      // Safely fall back to unindexed JSON1 execution
    }
  }

  closeArtifact(artifactId: string): void {
    const existing = this.handles.get(artifactId);
    if (existing) {
      try {
        existing.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Ignore checkpoint error before close
      }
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
    const raw = this.getArtifactDir(artifactId);
    if (!raw) return;
    const safeDir = resolveSafeArtifactDirSync(raw);
    if (!safeDir) throw new ArtifactDbError('unavailable', `Artifact "${artifactId}" directory unavailable.`);
    try { assertArtifactDbFilesSafeSync(safeDir); } catch { throw new ArtifactDbError('unavailable', 'Refusing symlink or directory for artifact database file.'); }
    for (const suffix of ['', '-wal', '-shm']) rmSync(join(safeDir, `data.db${suffix}`), { force: true });
    this.notifyChange(artifactId);
  }

  async statsAsync(artifactId: string): Promise<ArtifactDbStats> {
    const raw = this.getArtifactDirAsync ? await this.getArtifactDirAsync(artifactId) : this.getArtifactDir(artifactId);
    const safeDir = await resolveSafeArtifactDirAsync(raw);
    if (!safeDir || !(await checkArtifactDbFilesSafeAsync(safeDir))) return { docs: 0, bytes: 0, maxDocs: MAX_DOCS_PER_ARTIFACT, maxBytes: MAX_DB_BYTES };
    return this.stats(artifactId);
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

    const orderField = q.orderBy?.trim() || undefined;
    if (orderField !== undefined) {
      validateFieldPath(orderField);
    }

    const filterClauses: string[] = [];
    const filterParams: SQLInputValue[] = [];
    for (const f of filters) {
      filterClauses.push(compileFilterSql(f, filterParams));
    }

    const db = this.open(artifactId, false);
    if (!db) return { docs: [] };

    const candidates = collectAdaptiveIndexCandidates(filters, orderField);
    this.ensureAdaptiveIndexes(artifactId, db, col, candidates);

    const whereClauses: string[] = ['collection = ?', ...filterClauses];
    const params: SQLInputValue[] = [col, ...filterParams];

    const isDesc = Boolean(q.desc);
    const dirSql = isDesc ? 'DESC' : 'ASC';
    const orderPathLit =
      orderField && orderField !== '__id__' ? toSqlStringLiteral(toJson1Path(orderField)) : null;
    const orderRankSql = orderPathLit ? jsonKindRankSql(orderPathLit) : null;
    const orderValSql = orderPathLit ? `json_extract(data, ${orderPathLit})` : null;

    if (q.startAfter) {
      const cursorPath = q.startAfter.includes('/') ? q.startAfter : `${col}/${q.startAfter}`;
      const cursorWhere = ['path = ?', 'collection = ?', ...filterClauses].join(' AND ');
      const cursorParams: SQLInputValue[] = [cursorPath, col, ...filterParams];

      if (!orderField || orderField === '__id__') {
        const cursorRow = db
          .prepare(`SELECT doc_id FROM docs WHERE ${cursorWhere}`)
          .get(...cursorParams) as { doc_id: string } | undefined;
        if (cursorRow) {
          const cmpOp = orderField === '__id__' && isDesc ? '<' : '>';
          whereClauses.push(`(doc_id ${cmpOp} ?)`);
          params.push(cursorRow.doc_id);
        }
      } else {
        const cursorRow = db
          .prepare(
            `SELECT doc_id, ${orderRankSql} AS cursor_rank, ${orderValSql} AS cursor_val FROM docs WHERE ${cursorWhere}`,
          )
          .get(...cursorParams) as
          | { doc_id: string; cursor_rank: number; cursor_val: SQLInputValue }
          | undefined;
        if (cursorRow) {
          const cRank = Number(cursorRow.cursor_rank);
          if (cRank === 0) {
            if (isDesc) {
              whereClauses.push(`(${orderRankSql} = 0 AND doc_id > ?)`);
              params.push(cursorRow.doc_id);
            } else {
              whereClauses.push(`(${orderRankSql} > 0 OR (${orderRankSql} = 0 AND doc_id > ?))`);
              params.push(cursorRow.doc_id);
            }
          } else {
            const cmpOp = isDesc ? '<' : '>';
            whereClauses.push(
              `(${orderRankSql} ${cmpOp} ? OR (${orderRankSql} = ? AND (${orderValSql} ${cmpOp} ? OR (${orderValSql} = ? AND doc_id > ?))))`,
            );
            params.push(cRank, cRank, cursorRow.cursor_val, cursorRow.cursor_val, cursorRow.doc_id);
          }
        }
      }
    }

    const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.floor(q.limit ?? MAX_QUERY_LIMIT)));
    params.push(limit + 1);

    let selectSql: string;
    if (!orderField || orderField === '__id__') {
      const idDir = orderField === '__id__' ? dirSql : 'ASC';
      selectSql =
        `SELECT d.path, d.doc_id, d.data, d.version, d.updated_at ` +
        `FROM (SELECT rowid AS _rid, doc_id AS _id FROM docs WHERE ${whereClauses.join(' AND ')} ORDER BY doc_id ${idDir} LIMIT ?) AS k ` +
        `JOIN docs AS d ON d.rowid = k._rid ` +
        `ORDER BY k._id ${idDir}`;
    } else {
      selectSql =
        `SELECT d.path, d.doc_id, d.data, d.version, d.updated_at ` +
        `FROM (SELECT rowid AS _rid, ${orderRankSql} AS _r, ${orderValSql} AS _v, doc_id AS _id FROM docs WHERE ${whereClauses.join(' AND ')} ORDER BY _r ${dirSql}, _v ${dirSql}, _id ASC LIMIT ?) AS k ` +
        `JOIN docs AS d ON d.rowid = k._rid ` +
        `ORDER BY k._r ${dirSql}, k._v ${dirSql}, k._id ASC`;
    }

    const rows = db.prepare(selectSql).all(...params) as Array<{
      path: string;
      doc_id: string;
      data: string;
      version: number;
      updated_at: number;
    }>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const docs: ArtifactDbDoc[] = pageRows.map((r) => ({
      path: r.path,
      id: r.doc_id,
      data: JSON.parse(r.data) as Record<string, unknown>,
      version: Number(r.version),
      updatedAt: Number(r.updated_at),
    }));

    return {
      docs,
      ...(hasMore && docs.length > 0 ? { nextCursor: docs[docs.length - 1]!.path } : {}),
    };
  }

  count(artifactId: string, q: ArtifactDbQuery): number {
    const segs = checkDbPath(q.collection, false);
    const col = segs.join('/');
    const filters = q.where ?? [];
    if (filters.length > MAX_QUERY_FILTERS) {
      throw new ArtifactDbError('invalid_argument', `At most ${MAX_QUERY_FILTERS} where filters allowed.`);
    }

    const filterClauses: string[] = [];
    const filterParams: SQLInputValue[] = [];
    for (const f of filters) {
      filterClauses.push(compileFilterSql(f, filterParams));
    }

    const db = this.open(artifactId, false);
    if (!db) return 0;

    if (filters.length === 0) {
      const row = db
        .prepare('SELECT COUNT(*) AS cnt FROM docs WHERE collection = ?')
        .get(col) as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    }

    const candidates = collectAdaptiveIndexCandidates(filters);
    this.ensureAdaptiveIndexes(artifactId, db, col, candidates);

    const whereSql = ['collection = ?', ...filterClauses].join(' AND ');
    const row = db
      .prepare(`SELECT COUNT(*) AS cnt FROM docs WHERE ${whereSql}`)
      .get(col, ...filterParams) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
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
    const safe = resolveSafeArtifactDirSync(this.getArtifactDir(artifactId));
    if (!safe) return 0;
    try {
      const lst = lstatSync(join(safe, 'data.db'));
      return !lst.isSymbolicLink() && lst.isFile() ? lst.size : 0;
    } catch {
      return 0;
    }
  }
}
