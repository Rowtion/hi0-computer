import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { OutputOwnerInfo, WorkspaceOutputItem } from './activity.js';
import { resolveSafeSpacePath, type LinkedHostFolder } from './space-config.js';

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

  const canonicalPath =
    rel.startsWith('host/') || rel.startsWith('projects/') ? `/${rel}` : `/workspace/${rel}`;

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
  private loadedFilePath: string | null = null;
  private readonly getSpaceDir: () => string | undefined;

  constructor(options: { getSpaceDir: () => string | undefined }) {
    this.getSpaceDir = options.getSpaceDir;
  }

  private getStoreFilePath(): string | null {
    const dir = this.getSpaceDir();
    if (!dir || !dir.trim()) return null;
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

  private ensureLoaded(): void {
    const target = this.getStoreFilePath();
    if (target === this.loadedFilePath) return;
    this.loadedFilePath = target;
    this.records.clear();
    if (!target || !existsSync(target)) return;
    try {
      const raw = JSON.parse(readFileSync(target, 'utf8')) as Partial<PersistedDeclaredOutputsFile>;
      if (!Array.isArray(raw.items)) return;
      for (const item of raw.items) {
        if (!item || typeof item.relPath !== 'string' || !item.relPath.trim()) continue;
        const norm = normalizeDeclaredOutputPath(item.relPath);
        if (!norm) continue;
        const name =
          typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : basename(norm.relPath);
        const title =
          typeof item.title === 'string' && item.title.trim()
            ? item.title.trim().slice(0, 96)
            : deriveFallbackTitle(name);
        const createdAtMs =
          typeof item.createdAtMs === 'number' &&
          Number.isFinite(item.createdAtMs) &&
          item.createdAtMs > 0
            ? item.createdAtMs
            : Date.now();
        const updatedAtMs =
          typeof item.updatedAtMs === 'number' &&
          Number.isFinite(item.updatedAtMs) &&
          item.updatedAtMs > 0
            ? item.updatedAtMs
            : createdAtMs;
        this.records.set(norm.relPath, {
          relPath: norm.relPath,
          path: norm.canonicalPath,
          name,
          title,
          createdAtMs,
          updatedAtMs,
          ...(typeof item.ownerUserId === 'string' ? { ownerUserId: item.ownerUserId } : {}),
          ...(typeof item.ownerDisplayName === 'string'
            ? { ownerDisplayName: item.ownerDisplayName }
            : {}),
          ...(typeof item.ownerColor === 'string' ? { ownerColor: item.ownerColor } : {}),
          ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
          ...(typeof item.turnId === 'string' ? { turnId: item.turnId } : {}),
        });
      }
    } catch {
      // Ignore corrupt registry file; will rewrite cleanly on next declare
    }
  }

  private persist(): void {
    const target = this.getStoreFilePath();
    if (!target) return;
    let tmpPath: string | null = null;
    try {
      const parentDir = dirname(target);
      mkdirSync(parentDir, { recursive: true });
      if (lstatSync(parentDir).isSymbolicLink()) return;
      const ordered = Array.from(this.records.values())
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, MAX_DECLARED_OUTPUTS);
      const payload: PersistedDeclaredOutputsFile = {
        version: 1,
        items: ordered,
      };
      // Atomic temp-file + rename never follows a symlink planted at outputs.json
      tmpPath = `${target}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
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
        ...(meta.sessionId
          ? { sessionId: meta.sessionId }
          : existing?.sessionId
            ? { sessionId: existing.sessionId }
            : {}),
        ...(meta.turnId
          ? { turnId: meta.turnId }
          : existing?.turnId
            ? { turnId: existing.turnId }
            : {}),
      };

      // Suppress unused local lint warning for diskSize while keeping stat check intact
      void diskSize;
      this.records.set(norm.relPath, next);
      recorded.push(next);
    }

    if (recorded.length > 0) {
      // Cap total stored records
      if (this.records.size > MAX_DECLARED_OUTPUTS) {
        const sorted = Array.from(this.records.values()).sort(
          (a, b) => b.updatedAtMs - a.updatedAtMs,
        );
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
   * Clear all declared deliverables from the registry.
   */
  clear(): void {
    this.ensureLoaded();
    if (this.records.size === 0) return;
    this.records.clear();
    this.persist();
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

    const items: WorkspaceOutputItem[] = [];
    for (const rec of this.records.values()) {
      let size = 0;
      let mtimeMs = rec.updatedAtMs;
      if (wsRoot) {
        try {
          const abs = resolveSafeSpacePath(wsRoot, rec.relPath, extraRoots);
          if (!existsSync(abs)) continue;
          const st = statSync(abs);
          if (st.isDirectory()) continue;
          size = st.size;
          mtimeMs = Math.max(rec.updatedAtMs, st.mtimeMs);
        } catch {
          continue;
        }
      }

      const norm = normalizeDeclaredOutputPath(rec.relPath);
      const area = norm?.area ?? 'out';
      const freshOwner =
        rec.ownerUserId && resolveUserById ? resolveUserById(rec.ownerUserId) : null;

      items.push({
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
      });
    }

    items.sort((a, b) => (b.createdAtMs ?? b.mtimeMs) - (a.createdAtMs ?? a.mtimeMs));
    return items.slice(0, Math.max(1, limit));
  }
}
