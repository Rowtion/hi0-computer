import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  promises as fsPromises,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { OutputOwnerInfo, WorkspaceOutputItem } from './activity.js';
import {
  resolveExistingSafeSpacePathAsync,
  resolveExistingSafeSpacePathSync,
  resolveSafeSpacePath,
  resolveSafeSpacePathAsync,
  type LinkedHostFolder,
} from './space-config.js';

export interface DeclaredOutputInput {
  /** Path to the final deliverable (e.g. `/workspace/out/solar/index.html`, `out/report.pdf`, `/host/repo/demo.html`) */
  path: string;
  /** Short human-readable deliverable title in the user's language */
  title: string;
}

export interface DeclaredOutputRecord {
  /** Normalized workspace-relative lookup key (`out/solar/index.html`, `host/repo/demo.html`, `projects/foo/bar.pdf`) */
  relPath: string;
  /** Canonical display path (`/workspace/out/solar/index.html`, `/host/repo/demo.html`, `/projects/foo/bar.pdf`) */
  path: string;
  /** Basename of the deliverable file */
  name: string;
  /** Human-readable title declared by the Agent */
  title: string;
  /** First time this deliverable was declared (ms epoch) */
  createdAtMs: number;
  /** Latest time this deliverable was declared or updated (ms epoch) */
  updatedAtMs: number;
  ownerUserId?: string;
  ownerDisplayName?: string;
  ownerColor?: string;
  sessionId?: string;
  turnId?: string;
}

interface PersistedDeclaredOutputsFile {
  version: 1;
  items: DeclaredOutputRecord[];
}

const MAX_DECLARED_OUTPUTS = 200;

/**
 * Normalize a declared deliverable path into `{ relPath, canonicalPath, area }`.
 * Rejects path traversal (`..`), null bytes, and empty paths.
 */
export function normalizeDeclaredOutputPath(rawPath: string): {
  relPath: string;
  canonicalPath: string;
  area: 'out' | 'downloads' | 'user';
} | null {
  const trimmed = rawPath.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0')) return null;

  let rel = trimmed;
  if (rel.startsWith('/workspace/')) {
    rel = rel.slice('/workspace/'.length);
  } else if (rel === '/workspace') {
    return null;
  } else if (rel.startsWith('/host/')) {
    rel = rel.slice(1); // -> host/...
  } else if (rel.startsWith('/projects/')) {
    rel = rel.slice(1); // -> projects/...
  } else if (rel.startsWith('/')) {
    rel = rel.replace(/^\/+/, '');
  }

  rel = rel.replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!rel) return null;

  const segments = rel.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  if (rel === '.hi0/tool-results' || rel.startsWith('.hi0/tool-results/')) {
    return null;
  }

  const canonicalPath =
    rel.startsWith('host/') || rel.startsWith('projects/')
      ? `/${rel}`
      : `/workspace/${rel}`;

  const area: 'out' | 'downloads' | 'user' = rel.startsWith('downloads/')
    ? 'downloads'
    : rel.startsWith('out/')
      ? 'out'
      : 'user';

  return { relPath: rel, canonicalPath, area };
}

function deriveFallbackTitle(fileName: string): string {
  const withoutExt = fileName.replace(/\.[^.]+$/, '');
  const clean = withoutExt.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean || fileName;
}

/**
 * Pure Declared Outputs Library Store (Strategy A).
 *
 * Only deliverables explicitly declared by external Agents via MCP `declare.outputs`
 * enter the Hi0 Outputs Library. Never scans arbitrary workspace scratch files.
 * Persists atomically to `<spaceDir>/.hi0/outputs.json` when a space directory is active.
 */
export class DeclaredOutputsStore {
  private readonly records = new Map<string, DeclaredOutputRecord>();
  private loadedSpaceDir: string | null | undefined = undefined;
  private spaceGeneration = 0;
  private syncPersistVersion = 0;
  private persistQueue: Promise<void> = Promise.resolve();
  private readonly getSpaceDir: () => string | undefined;

  constructor(options: { getSpaceDir: () => string | undefined }) {
    this.getSpaceDir = options.getSpaceDir;
  }

  private getNormalizedSpaceDir(): string | null {
    const dir = this.getSpaceDir();
    return dir && dir.trim() ? dir : null;
  }

  private getStoreFilePath(): string | null {
    const dir = this.getNormalizedSpaceDir();
    if (!dir) return null;
    const hi0Dir = join(dir, '.hi0');
    const storeFile = join(hi0Dir, 'outputs.json');
    try {
      if (existsSync(hi0Dir) && lstatSync(hi0Dir).isSymbolicLink()) return null;
      if (existsSync(storeFile) && lstatSync(storeFile).isSymbolicLink()) return null;
    } catch {
      return null;
    }
    return storeFile;
  }

  private async getStoreFilePathAsync(dir: string): Promise<string | null> {
    const hi0Dir = join(dir, '.hi0');
    const storeFile = join(hi0Dir, 'outputs.json');
    try {
      const hi0Stat = await fsPromises.lstat(hi0Dir);
      if (hi0Stat.isSymbolicLink()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      return null;
    }
    try {
      const fileStat = await fsPromises.lstat(storeFile);
      if (fileStat.isSymbolicLink()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      return null;
    }
    return storeFile;
  }

  private async getWritableStoreFilePathAsync(dir: string): Promise<string | null> {
    const hi0Dir = join(dir, '.hi0');
    const storeFile = join(hi0Dir, 'outputs.json');
    try {
      const hi0Stat = await fsPromises.lstat(hi0Dir);
      if (hi0Stat.isSymbolicLink()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
    }
    try {
      const fileStat = await fsPromises.lstat(storeFile);
      if (fileStat.isSymbolicLink()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
    }
    return storeFile;
  }

  private parsePersistedRecords(rawText: string): DeclaredOutputRecord[] {
    const parsed: DeclaredOutputRecord[] = [];
    try {
      const raw = JSON.parse(rawText) as Partial<PersistedDeclaredOutputsFile>;
      if (!Array.isArray(raw.items)) return parsed;
      for (const item of raw.items) {
        if (!item || typeof item.relPath !== 'string' || !item.relPath.trim()) continue;
        const norm = normalizeDeclaredOutputPath(item.relPath);
        if (!norm) continue;
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : basename(norm.relPath);
        const title =
          typeof item.title === 'string' && item.title.trim()
            ? item.title.trim().slice(0, 96)
            : deriveFallbackTitle(name);
        const createdAtMs =
          typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs) && item.createdAtMs > 0
            ? item.createdAtMs
            : Date.now();
        const updatedAtMs =
          typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs) && item.updatedAtMs > 0
            ? item.updatedAtMs
            : createdAtMs;
        parsed.push({
          relPath: norm.relPath,
          path: norm.canonicalPath,
          name,
          title,
          createdAtMs,
          updatedAtMs,
          ...(typeof item.ownerUserId === 'string' ? { ownerUserId: item.ownerUserId } : {}),
          ...(typeof item.ownerDisplayName === 'string' ? { ownerDisplayName: item.ownerDisplayName } : {}),
          ...(typeof item.ownerColor === 'string' ? { ownerColor: item.ownerColor } : {}),
          ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
          ...(typeof item.turnId === 'string' ? { turnId: item.turnId } : {}),
        });
      }
    } catch {
      // Ignore corrupt registry file; will rewrite cleanly on next declare
    }
    return parsed;
  }

  private ensureLoaded(): void {
    const normalizedDir = this.getNormalizedSpaceDir();
    if (normalizedDir === this.loadedSpaceDir) return;
    this.loadedSpaceDir = normalizedDir;
    this.spaceGeneration += 1;
    this.records.clear();
    if (!normalizedDir) return;
    const target = this.getStoreFilePath();
    if (!target || !existsSync(target)) return;
    try {
      const parsed = this.parsePersistedRecords(readFileSync(target, 'utf8'));
      for (const rec of parsed) {
        this.records.set(rec.relPath, rec);
      }
    } catch {
      // Ignore unreadable registry file; will rewrite cleanly on next declare
    }
  }

  private async ensureLoadedAsync(): Promise<void> {
    const normalizedDir = this.getNormalizedSpaceDir();
    if (normalizedDir === this.loadedSpaceDir) return;

    let parsed: DeclaredOutputRecord[] = [];
    if (normalizedDir) {
      const target = await this.getStoreFilePathAsync(normalizedDir);
      if (target) {
        try {
          const rawText = await fsPromises.readFile(target, 'utf8');
          parsed = this.parsePersistedRecords(rawText);
        } catch {
          // Ignore unreadable registry file; will rewrite cleanly on next declare
        }
      }
    }

    const currentDir = this.getNormalizedSpaceDir();
    if (currentDir !== normalizedDir) {
      // Space directory changed while awaiting I/O; reload for the current directory
      await this.ensureLoadedAsync();
      return;
    }
    if (this.loadedSpaceDir === normalizedDir) {
      // Another sync or async load already populated this space directory while we awaited I/O
      return;
    }

    this.loadedSpaceDir = normalizedDir;
    this.spaceGeneration += 1;
    this.records.clear();
    for (const rec of parsed) {
      this.records.set(rec.relPath, rec);
    }
  }

  private buildPersistedPayload(): PersistedDeclaredOutputsFile {
    const ordered = Array.from(this.records.values())
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, MAX_DECLARED_OUTPUTS);
    return {
      version: 1,
      items: ordered,
    };
  }

  private persist(): void {
    this.syncPersistVersion += 1;
    const target = this.getStoreFilePath();
    if (!target) return;
    let tmpPath: string | null = null;
    try {
      const parentDir = dirname(target);
      mkdirSync(parentDir, { recursive: true });
      if (lstatSync(parentDir).isSymbolicLink()) return;
      const payload = this.buildPersistedPayload();
      // Atomic temp-file + rename never follows a symlink planted at outputs.json
      tmpPath = `${target}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      renameSync(tmpPath, target);
      tmpPath = null;
    } catch {
      if (tmpPath) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Ignore cleanup error
        }
      }
      // Non-fatal persistence error
    }
  }

  private isPersistTargetStillCurrent(
    expectedSpaceDir: string,
    expectedGeneration: number,
    expectedSyncPersistVersion: number,
  ): boolean {
    return (
      this.spaceGeneration === expectedGeneration &&
      this.syncPersistVersion === expectedSyncPersistVersion &&
      this.loadedSpaceDir === expectedSpaceDir &&
      this.getNormalizedSpaceDir() === expectedSpaceDir
    );
  }

  private async persistAsync(
    expectedSpaceDir: string,
    expectedGeneration: number,
    expectedSyncPersistVersion: number,
    payload: PersistedDeclaredOutputsFile,
  ): Promise<void> {
    if (!this.isPersistTargetStillCurrent(expectedSpaceDir, expectedGeneration, expectedSyncPersistVersion)) {
      return;
    }
    const target = await this.getWritableStoreFilePathAsync(expectedSpaceDir);
    if (!target) return;
    if (!this.isPersistTargetStillCurrent(expectedSpaceDir, expectedGeneration, expectedSyncPersistVersion)) {
      return;
    }
    let tmpPath: string | null = null;
    try {
      const parentDir = dirname(target);
      await fsPromises.mkdir(parentDir, { recursive: true });
      if ((await fsPromises.lstat(parentDir)).isSymbolicLink()) return;
      if (!this.isPersistTargetStillCurrent(expectedSpaceDir, expectedGeneration, expectedSyncPersistVersion)) {
        return;
      }
      // Atomic temp-file + rename never follows a symlink planted at outputs.json
      tmpPath = `${target}.${randomBytes(6).toString('hex')}.tmp`;
      await fsPromises.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      if (!this.isPersistTargetStillCurrent(expectedSpaceDir, expectedGeneration, expectedSyncPersistVersion)) {
        await fsPromises.rm(tmpPath, { force: true }).catch(() => {});
        tmpPath = null;
        return;
      }
      await fsPromises.rename(tmpPath, target);
      tmpPath = null;
    } catch {
      if (tmpPath) {
        await fsPromises.rm(tmpPath, { force: true }).catch(() => {});
      }
      // Non-fatal persistence error
    }
  }

  private enqueuePersistAsync(): Promise<void> {
    const expectedSpaceDir = this.loadedSpaceDir;
    if (!expectedSpaceDir) return Promise.resolve();
    const expectedGeneration = this.spaceGeneration;
    const expectedSyncPersistVersion = this.syncPersistVersion;
    const payload = this.buildPersistedPayload();
    const next = this.persistQueue.then(
      () => this.persistAsync(expectedSpaceDir, expectedGeneration, expectedSyncPersistVersion, payload),
      () => this.persistAsync(expectedSpaceDir, expectedGeneration, expectedSyncPersistVersion, payload),
    );
    this.persistQueue = next;
    return next;
  }

  /**
   * Upsert one or more Agent-declared deliverables.
   * Re-declaring the same path preserves `createdAtMs` and updates `title` & `updatedAtMs`.
   */
  declareOutputs(
    inputs: readonly DeclaredOutputInput[],
    meta: {
      owner?: OutputOwnerInfo;
      sessionId?: string;
      turnId?: string;
      now?: number;
      wsRoot?: string;
      extraRoots?: readonly LinkedHostFolder[];
    } = {},
  ): DeclaredOutputRecord[] {
    this.ensureLoaded();
    const now = meta.now ?? Date.now();
    const recorded: DeclaredOutputRecord[] = [];

    for (const item of inputs) {
      if (!item || typeof item.path !== 'string') continue;
      const norm = normalizeDeclaredOutputPath(item.path);
      if (!norm) continue;

      // Verify path resolves safely inside workspace or active host/linked roots (if wsRoot available)
      let diskSize = 0;
      let diskMtimeMs = 0;
      if (meta.wsRoot) {
        try {
          const abs = resolveSafeSpacePath(meta.wsRoot, norm.relPath, meta.extraRoots ?? []);
          if (existsSync(abs)) {
            const st = statSync(abs);
            if (st.isDirectory()) continue; // Outputs Library holds deliverable files, not folders
            diskSize = st.size;
            diskMtimeMs = st.mtimeMs;
          }
        } catch {
          // Reject unsafe escaping paths
          continue;
        }
      }

      const name = basename(norm.relPath);
      const cleanTitle =
        typeof item.title === 'string' && item.title.trim()
          ? item.title.replace(/\s+/g, ' ').trim().slice(0, 96)
          : deriveFallbackTitle(name);

      const existing = this.records.get(norm.relPath);
      const createdAtMs = existing?.createdAtMs ?? now;
      const updatedAtMs = Math.max(now, diskMtimeMs || 0);

      const next: DeclaredOutputRecord = {
        relPath: norm.relPath,
        path: norm.canonicalPath,
        name,
        title: cleanTitle,
        createdAtMs,
        updatedAtMs,
        ...(meta.owner?.userId
          ? {
              ownerUserId: meta.owner.userId,
              ownerDisplayName: meta.owner.displayName,
              ownerColor: meta.owner.color,
            }
          : existing?.ownerUserId
            ? {
                ownerUserId: existing.ownerUserId,
                ownerDisplayName: existing.ownerDisplayName,
                ownerColor: existing.ownerColor,
              }
            : {}),
        ...(meta.sessionId ? { sessionId: meta.sessionId } : existing?.sessionId ? { sessionId: existing.sessionId } : {}),
        ...(meta.turnId ? { turnId: meta.turnId } : existing?.turnId ? { turnId: existing.turnId } : {}),
      };

      // Suppress unused local lint warning for diskSize while keeping stat check intact
      void diskSize;
      this.records.set(norm.relPath, next);
      recorded.push(next);
    }

    if (recorded.length > 0) {
      // Cap total stored records
      if (this.records.size > MAX_DECLARED_OUTPUTS) {
        const sorted = Array.from(this.records.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        this.records.clear();
        for (const rec of sorted.slice(0, MAX_DECLARED_OUTPUTS)) {
          this.records.set(rec.relPath, rec);
        }
      }
      this.persist();
    }

    return recorded;
  }

  /**
   * Asynchronously upsert one or more Agent-declared deliverables.
   * Re-declaring the same path preserves `createdAtMs` and updates `title` & `updatedAtMs`.
   * Disk writes are serialized through an in-class Promise queue and guarded against space switches.
   */
  async declareOutputsAsync(
    inputs: readonly DeclaredOutputInput[],
    meta: {
      owner?: OutputOwnerInfo;
      sessionId?: string;
      turnId?: string;
      now?: number;
      wsRoot?: string;
      extraRoots?: readonly LinkedHostFolder[];
    } = {},
  ): Promise<DeclaredOutputRecord[]> {
    await this.ensureLoadedAsync();
    const initialSpaceDir = this.loadedSpaceDir;
    const now = meta.now ?? Date.now();
    const canonicalRootCache = meta.wsRoot ? new Map<string, Promise<string | null>>() : undefined;

    const validated: Array<{
      norm: NonNullable<ReturnType<typeof normalizeDeclaredOutputPath>>;
      item: DeclaredOutputInput;
      diskMtimeMs: number;
    }> = [];

    for (const item of inputs) {
      if (!item || typeof item.path !== 'string') continue;
      const norm = normalizeDeclaredOutputPath(item.path);
      if (!norm) continue;

      let diskMtimeMs = 0;
      if (meta.wsRoot) {
        try {
          const abs = await resolveSafeSpacePathAsync(
            meta.wsRoot,
            norm.relPath,
            meta.extraRoots ?? [],
            canonicalRootCache,
          );
          try {
            const st = await fsPromises.stat(abs);
            if (st.isDirectory()) continue; // Outputs Library holds deliverable files, not folders
            diskMtimeMs = st.mtimeMs;
          } catch (statErr) {
            if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              continue;
            }
          }
        } catch {
          // Reject unsafe escaping paths
          continue;
        }
      }

      validated.push({ norm, item, diskMtimeMs });
    }

    if (validated.length === 0) return [];

    await this.ensureLoadedAsync();
    if (this.loadedSpaceDir !== initialSpaceDir) {
      // Space directory switched while awaiting path validation; do not mutate the new space
      return [];
    }

    const recorded: DeclaredOutputRecord[] = [];
    for (const { norm, item, diskMtimeMs } of validated) {
      const name = basename(norm.relPath);
      const cleanTitle =
        typeof item.title === 'string' && item.title.trim()
          ? item.title.replace(/\s+/g, ' ').trim().slice(0, 96)
          : deriveFallbackTitle(name);

      const existing = this.records.get(norm.relPath);
      const createdAtMs = existing?.createdAtMs ?? now;
      const updatedAtMs = Math.max(now, diskMtimeMs || 0);

      const next: DeclaredOutputRecord = {
        relPath: norm.relPath,
        path: norm.canonicalPath,
        name,
        title: cleanTitle,
        createdAtMs,
        updatedAtMs,
        ...(meta.owner?.userId
          ? {
              ownerUserId: meta.owner.userId,
              ownerDisplayName: meta.owner.displayName,
              ownerColor: meta.owner.color,
            }
          : existing?.ownerUserId
            ? {
                ownerUserId: existing.ownerUserId,
                ownerDisplayName: existing.ownerDisplayName,
                ownerColor: existing.ownerColor,
              }
            : {}),
        ...(meta.sessionId ? { sessionId: meta.sessionId } : existing?.sessionId ? { sessionId: existing.sessionId } : {}),
        ...(meta.turnId ? { turnId: meta.turnId } : existing?.turnId ? { turnId: existing.turnId } : {}),
      };

      this.records.set(norm.relPath, next);
      recorded.push(next);
    }

    if (recorded.length > 0) {
      if (this.records.size > MAX_DECLARED_OUTPUTS) {
        const sorted = Array.from(this.records.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        this.records.clear();
        for (const rec of sorted.slice(0, MAX_DECLARED_OUTPUTS)) {
          this.records.set(rec.relPath, rec);
        }
      }
      await this.enqueuePersistAsync();
    }

    return recorded;
  }

  /**
   * Remove a deliverable from the Outputs Library display registry (never deletes the disk file).
   */
  remove(rawPath: string): boolean {
    this.ensureLoaded();
    const norm = normalizeDeclaredOutputPath(rawPath);
    if (!norm) return false;
    const deleted = this.records.delete(norm.relPath);
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  /**
   * Asynchronously remove a deliverable from the Outputs Library display registry (never deletes the disk file).
   */
  async removeAsync(rawPath: string): Promise<boolean> {
    await this.ensureLoadedAsync();
    const norm = normalizeDeclaredOutputPath(rawPath);
    if (!norm) return false;
    const deleted = this.records.delete(norm.relPath);
    if (deleted) {
      await this.enqueuePersistAsync();
    }
    return deleted;
  }

  /**
   * Clear all declared deliverables from the registry.
   */
  clear(): void {
    this.ensureLoaded();
    if (this.records.size === 0) return;
    this.records.clear();
    this.persist();
  }

  /**
   * Asynchronously clear all declared deliverables from the registry.
   */
  async clearAsync(): Promise<void> {
    await this.ensureLoadedAsync();
    if (this.records.size === 0) return;
    this.records.clear();
    await this.enqueuePersistAsync();
  }

  private buildOutputItem(
    rec: DeclaredOutputRecord,
    size: number,
    mtimeMs: number,
    resolveUserById?: (userId: string) => OutputOwnerInfo | null,
  ): WorkspaceOutputItem {
    const norm = normalizeDeclaredOutputPath(rec.relPath);
    const area = norm?.area ?? 'out';
    const freshOwner = rec.ownerUserId && resolveUserById ? resolveUserById(rec.ownerUserId) : null;

    return {
      path: rec.path,
      name: rec.name,
      title: rec.title,
      area,
      size,
      createdAtMs: rec.createdAtMs,
      mtimeMs,
      isDirectory: false,
      ownerUserId: freshOwner?.userId ?? rec.ownerUserId,
      ownerDisplayName: freshOwner?.displayName ?? rec.ownerDisplayName,
      ownerColor: freshOwner?.color ?? rec.ownerColor,
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
    };
  }

  /**
   * List declared deliverables enriched with live disk size and modification timestamp.
   * Entries whose underlying file no longer exists on disk are omitted.
   */
  list(
    wsRoot: string | undefined,
    extraRoots: readonly LinkedHostFolder[] = [],
    resolveUserById?: (userId: string) => OutputOwnerInfo | null,
    limit = 120,
  ): WorkspaceOutputItem[] {
    this.ensureLoaded();
    if (this.records.size === 0) return [];

    const maxItems = Math.max(1, limit);
    const ordered = Array.from(this.records.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
    const items: WorkspaceOutputItem[] = [];
    const canonicalRootCache = wsRoot ? new Map<string, string | null>() : undefined;

    for (const rec of ordered) {
      let size = 0;
      let mtimeMs = rec.updatedAtMs;
      if (wsRoot) {
        const abs = resolveExistingSafeSpacePathSync(
          wsRoot,
          rec.relPath,
          extraRoots,
          canonicalRootCache,
        );
        if (!abs) continue;
        try {
          const st = statSync(abs);
          if (st.isDirectory()) continue;
          size = st.size;
          mtimeMs = Math.max(rec.updatedAtMs, st.mtimeMs);
        } catch {
          continue;
        }
      }

      items.push(this.buildOutputItem(rec, size, mtimeMs, resolveUserById));
      if (items.length >= maxItems) break;
    }

    return items;
  }

  /**
   * Asynchronously list declared deliverables enriched with live disk size and
   * modification timestamp, validating in small bounded batches with early exit.
   * Entries whose underlying file no longer exists on disk are omitted.
   */
  async listAsync(
    wsRoot: string | undefined,
    extraRoots: readonly LinkedHostFolder[] = [],
    resolveUserById?: (userId: string) => OutputOwnerInfo | null,
    limit = 120,
  ): Promise<WorkspaceOutputItem[]> {
    await this.ensureLoadedAsync();
    if (this.records.size === 0) return [];

    const maxItems = Math.max(1, limit);
    const ordered = Array.from(this.records.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
    const items: WorkspaceOutputItem[] = [];

    if (!wsRoot) {
      for (const rec of ordered) {
        items.push(this.buildOutputItem(rec, 0, rec.updatedAtMs, resolveUserById));
        if (items.length >= maxItems) break;
      }
      return items;
    }

    const canonicalRootCache = new Map<string, Promise<string | null>>();
    const MAX_BATCH_SIZE = 16;
    let index = 0;

    while (index < ordered.length && items.length < maxItems) {
      const remaining = maxItems - items.length;
      const batchSize = Math.min(MAX_BATCH_SIZE, remaining, ordered.length - index);
      const batch = ordered.slice(index, index + batchSize);
      index += batchSize;

      const resolvedBatch = await Promise.all(
        batch.map(async (rec): Promise<WorkspaceOutputItem | null> => {
          const abs = await resolveExistingSafeSpacePathAsync(
            wsRoot,
            rec.relPath,
            extraRoots,
            canonicalRootCache,
          );
          if (!abs) return null;
          try {
            const st = await fsPromises.stat(abs);
            if (st.isDirectory()) return null;
            return this.buildOutputItem(
              rec,
              st.size,
              Math.max(rec.updatedAtMs, st.mtimeMs),
              resolveUserById,
            );
          } catch {
            return null;
          }
        }),
      );

      for (const item of resolvedBatch) {
        if (item) {
          items.push(item);
          if (items.length >= maxItems) break;
        }
      }
    }

    return items;
  }
}
