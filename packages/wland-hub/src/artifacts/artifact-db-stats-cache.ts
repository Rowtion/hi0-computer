import { stat as fsStat, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

interface DbFileStamp {
  dbMtimeMs: number | null;
  dbSize: number | null;
  walMtimeMs: number | null;
  walSize: number | null;
}

interface StatsCacheEntry extends DbFileStamp {
  dbPath: string;
  docs: number;
  bytes: number;
}

function statFileSync(filePath: string): { mtimeMs: number; size: number } | null {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    return st ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

function getDbFileStampSync(dbPath: string): DbFileStamp {
  const dbSt = statFileSync(dbPath);
  const walSt = statFileSync(`${dbPath}-wal`);
  return {
    dbMtimeMs: dbSt?.mtimeMs ?? null,
    dbSize: dbSt?.size ?? null,
    walMtimeMs: walSt?.mtimeMs ?? null,
    walSize: walSt?.size ?? null,
  };
}

function getDbFileStampAsync(dbPath: string): Promise<DbFileStamp> {
  return new Promise((resolve) => {
    let pending = 2;
    let dbMtimeMs: number | null = null;
    let dbSize: number | null = null;
    let walMtimeMs: number | null = null;
    let walSize: number | null = null;
    const done = () => {
      pending -= 1;
      if (pending === 0) {
        resolve({ dbMtimeMs, dbSize, walMtimeMs, walSize });
      }
    };
    fsStat(dbPath, (err, st) => {
      if (!err && st) {
        dbMtimeMs = st.mtimeMs;
        dbSize = st.size;
      }
      done();
    });
    fsStat(`${dbPath}-wal`, (err, st) => {
      if (!err && st) {
        walMtimeMs = st.mtimeMs;
        walSize = st.size;
      }
      done();
    });
  });
}

export function queryDbTotals(db: DatabaseSync): { cnt: number; total: number } {
  const row = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total FROM docs')
    .get() as { cnt?: number; total?: number } | undefined;
  return {
    cnt: Number(row?.cnt ?? 0),
    total: Number(row?.total ?? 0),
  };
}

function probeDbStatsReadOnly(dbPath: string): { docs: number; bytes: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const totals = queryDbTotals(db);
    return { docs: totals.cnt, bytes: totals.total };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('no such table')) {
      return { docs: 0, bytes: 0 };
    }
    throw err;
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error on read-only probe
    }
  }
}

export class ArtifactDbStatsCache {
  private readonly entries = new Map<string, StatsCacheEntry>();

  recordWrite(artifactId: string, dbPath: string, docs: number, bytes: number): void {
    const stamp = getDbFileStampSync(dbPath);
    this.entries.set(artifactId, { dbPath, docs, bytes, ...stamp });
  }

  recordCleared(artifactId: string, dbPath: string): void {
    this.entries.set(artifactId, {
      dbPath,
      docs: 0,
      bytes: 0,
      dbMtimeMs: null,
      dbSize: null,
      walMtimeMs: null,
      walSize: null,
    });
  }

  refreshStampAfterClose(artifactId: string, dbPath: string): void {
    const existing = this.entries.get(artifactId);
    if (!existing || existing.dbPath !== dbPath) return;
    const stamp = getDbFileStampSync(dbPath);
    this.entries.set(artifactId, { ...existing, ...stamp });
  }

  async resolveStatsAsync(
    artifactId: string,
    dbPath: string,
    getOpenDb: () => DatabaseSync | null,
  ): Promise<{ docs: number; bytes: number }> {
    const stamp = await getDbFileStampAsync(dbPath);
    if (stamp.dbMtimeMs === null) {
      this.recordCleared(artifactId, dbPath);
      return { docs: 0, bytes: 0 };
    }

    const cached = this.entries.get(artifactId);
    if (
      cached &&
      cached.dbPath === dbPath &&
      cached.dbMtimeMs === stamp.dbMtimeMs &&
      cached.dbSize === stamp.dbSize &&
      cached.walMtimeMs === stamp.walMtimeMs &&
      cached.walSize === stamp.walSize
    ) {
      return { docs: cached.docs, bytes: cached.bytes };
    }

    const openDb = getOpenDb();
    let fresh: { docs: number; bytes: number };
    if (openDb) {
      const totals = queryDbTotals(openDb);
      fresh = { docs: totals.cnt, bytes: totals.total };
    } else {
      fresh = probeDbStatsReadOnly(dbPath);
    }

    this.entries.set(artifactId, {
      dbPath,
      docs: fresh.docs,
      bytes: fresh.bytes,
      ...stamp,
    });
    return fresh;
  }
}
