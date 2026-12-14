import { createHash, randomBytes } from 'node:crypto';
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
import { dirname, join } from 'node:path';
import type { OutputOwnerInfo, StudioOutputAppSpec, WorkspaceOutputItem } from './activity.js';
import { normalizeDeclaredOutputPath } from './declared-outputs.js';
import { isValidDevPort } from './dev-port-proxy.js';
import { resolveSafeSpacePath, type LinkedHostFolder } from './space-config.js';

export interface DeclaredStudioInput {
  presentationId: string;
  slug?: string;
  title: string;
  subtitle?: string;
  port: number;
  entryPath: string;
  healthPath: string;
  scriptPath?: string;
  imagePath?: string;
  files?: ReadonlyArray<{ path: string; title?: string }>;
}

export interface DeclaredStudioRecord {
  studioId: string;
  slug?: string;
  relPath: string;
  path: string;
  title: string;
  subtitle?: string;
  port: number;
  entryPath: string;
  healthPath: string;
  scriptPath?: string;
  previewRelPath?: string;
  revealRelPath?: string;
  files?: Array<{ path: string; title?: string }>;
  presentationIds: string[];
  createdAtMs: number;
  updatedAtMs: number;
  ownerUserId?: string;
  ownerDisplayName?: string;
  ownerColor?: string;
  sessionId?: string;
}

interface PersistedDeclaredStudiosFile {
  version: 1;
  items: DeclaredStudioRecord[];
}

const MAX_DECLARED_STUDIOS = 80;
const MAX_PRESENTATION_IDS_PER_STUDIO = 16;
const STUDIO_ID_RE = /^st_[0-9a-f]{16}$/;
const PORTLESS_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

function toAsciiSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  if (!cleaned || /^\d+$/.test(cleaned) || !PORTLESS_SLUG_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

export function deriveStudioPortlessSlug(params: {
  alias?: string;
  title?: string;
  scriptPath?: string;
  port: number;
}): string {
  if (params.alias) {
    const fromAlias = toAsciiSlug(params.alias);
    if (fromAlias) return fromAlias;
  }
  if (params.scriptPath) {
    const parts = params.scriptPath.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length >= 2) {
      const parentDir = parts[parts.length - 2] ?? '';
      if (parentDir !== '.hi0-studios' && parentDir !== '.hi0' && parentDir !== 'workspace') {
        const fromDir = toAsciiSlug(parentDir);
        if (fromDir) return fromDir;
      }
    }
  }
  if (params.title) {
    const fromTitle = toAsciiSlug(params.title);
    if (fromTitle && fromTitle !== 'studio' && fromTitle !== 'hi0-studio') {
      return fromTitle;
    }
  }
  return `studio-${params.port}`;
}

export function computeStudioId(params: {
  port: number;
  entryPath: string;
  scriptPath?: string;
}): string {
  const cleanEntry = params.entryPath.trim() || '/';
  const identity = params.scriptPath
    ? `script:${params.scriptPath.trim()}::${cleanEntry}`
    : `port:${params.port}::${cleanEntry}`;
  const hex = createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, 16);
  return `st_${hex}`;
}

export function extractStudioIdFromPath(rawPathOrId: string): string | null {
  const trimmed = rawPathOrId.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0')) return null;
  if (STUDIO_ID_RE.test(trimmed)) return trimmed;
  const rel = trimmed.replace(/^\/workspace\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (rel.startsWith('__studio__/')) {
    const candidate = rel.slice('__studio__/'.length);
    return STUDIO_ID_RE.test(candidate) ? candidate : null;
  }
  return null;
}

function sanitizeCleanPath(rawPath: string | undefined): string | undefined {
  if (!rawPath || typeof rawPath !== 'string') return undefined;
  const norm = normalizeDeclaredOutputPath(rawPath);
  return norm?.relPath;
}

/**
 * Space-scoped persistent Studio App registry (`<spaceDir>/.hi0/studios.json`).
 *
 * Bridges two surfaces with one durable store:
 * 1. Standalone `Hi0.app` Outputs Board (`SpaceOutputsBoard` + `SpaceQuickLookOverlay` Click-to-Wake)
 * 2. Chat inline `hi0_present` cards (rehydrating historical `presentationId`s across Hub / App restarts
 *    so old cards never degrade into `INVALID_PRESENT_TOKEN` errors)
 */
export class DeclaredStudiosStore {
  private readonly records = new Map<string, DeclaredStudioRecord>();
  private loadedFilePath: string | null = null;
  private readonly getSpaceDir: () => string | undefined;

  constructor(options: { getSpaceDir: () => string | undefined }) {
    this.getSpaceDir = options.getSpaceDir;
  }

  private getStoreFilePath(): string | null {
    const dir = this.getSpaceDir();
    if (!dir || !dir.trim()) return null;
    const hi0Dir = join(dir, '.hi0');
    const storeFile = join(hi0Dir, 'studios.json');
    try {
      if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) return null;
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
      const raw = JSON.parse(readFileSync(target, 'utf8')) as Partial<PersistedDeclaredStudiosFile>;
      if (!Array.isArray(raw.items)) return;
      for (const item of raw.items) {
        if (!item || typeof item.studioId !== 'string' || !STUDIO_ID_RE.test(item.studioId)) continue;
        if (typeof item.port !== 'number' || !isValidDevPort(item.port)) continue;
        const entryPath =
          typeof item.entryPath === 'string' && item.entryPath.startsWith('/')
            ? item.entryPath
            : '/';
        const healthPath =
          typeof item.healthPath === 'string' && item.healthPath.startsWith('/')
            ? item.healthPath
            : '/health';
        const title =
          typeof item.title === 'string' && item.title.trim()
            ? item.title.trim().slice(0, 120)
            : 'Hi0 Studio';
        const subtitle =
          typeof item.subtitle === 'string' && item.subtitle.trim()
            ? item.subtitle.trim().slice(0, 160)
            : undefined;
        const scriptPath =
          typeof item.scriptPath === 'string' && item.scriptPath.startsWith('/workspace/')
            ? item.scriptPath
            : undefined;
        const previewRelPath = sanitizeCleanPath(item.previewRelPath);
        const revealRelPath = sanitizeCleanPath(item.revealRelPath);
        const presentationIds = Array.isArray(item.presentationIds)
          ? item.presentationIds
              .filter((id): id is string => typeof id === 'string' && id.startsWith('pres_'))
              .slice(-MAX_PRESENTATION_IDS_PER_STUDIO)
          : [];
        const files = Array.isArray(item.files)
          ? item.files
              .filter(
                (f): f is { path: string; title?: string } =>
                  Boolean(f && typeof f === 'object' && typeof f.path === 'string' && f.path.trim()),
              )
              .slice(0, 12)
              .map((f) => ({
                path: f.path.trim(),
                ...(typeof f.title === 'string' && f.title.trim()
                  ? { title: f.title.trim().slice(0, 80) }
                  : {}),
              }))
          : undefined;
        const createdAtMs =
          typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs) && item.createdAtMs > 0
            ? item.createdAtMs
            : Date.now();
        const updatedAtMs =
          typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs) && item.updatedAtMs > 0
            ? item.updatedAtMs
            : createdAtMs;
        const slug =
          typeof item.slug === 'string' &&
          PORTLESS_SLUG_RE.test(item.slug.trim().toLowerCase()) &&
          !/^\d+$/.test(item.slug.trim())
            ? item.slug.trim().toLowerCase()
            : undefined;
        const relPath = `__studio__/${item.studioId}`;
        this.records.set(item.studioId, {
          studioId: item.studioId,
          ...(slug ? { slug } : {}),
          relPath,
          path: `/workspace/${relPath}`,
          title,
          ...(subtitle ? { subtitle } : {}),
          port: item.port,
          entryPath,
          healthPath,
          ...(scriptPath ? { scriptPath } : {}),
          ...(previewRelPath ? { previewRelPath } : {}),
          ...(revealRelPath ? { revealRelPath } : {}),
          ...(files && files.length > 0 ? { files } : {}),
          presentationIds,
          createdAtMs,
          updatedAtMs,
          ...(typeof item.ownerUserId === 'string' ? { ownerUserId: item.ownerUserId } : {}),
          ...(typeof item.ownerDisplayName === 'string' ? { ownerDisplayName: item.ownerDisplayName } : {}),
          ...(typeof item.ownerColor === 'string' ? { ownerColor: item.ownerColor } : {}),
          ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
        });
      }
    } catch {
      // Ignore corrupt registry file; rewritten cleanly on next upsert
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
        .slice(0, MAX_DECLARED_STUDIOS);
      const payload: PersistedDeclaredStudiosFile = {
        version: 1,
        items: ordered,
      };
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
    }
  }

  upsertStudio(
    input: DeclaredStudioInput,
    meta: {
      owner?: OutputOwnerInfo;
      sessionId?: string;
      now?: number;
      wsRoot?: string;
      extraRoots?: readonly LinkedHostFolder[];
    } = {},
  ): DeclaredStudioRecord | null {
    this.ensureLoaded();
    if (!isValidDevPort(input.port)) return null;
    const now = meta.now ?? Date.now();
    const entryPath = input.entryPath.startsWith('/') ? input.entryPath : `/${input.entryPath}`;
    const healthPath = input.healthPath.startsWith('/') ? input.healthPath : `/${input.healthPath}`;
    const studioId = computeStudioId({
      port: input.port,
      entryPath,
      scriptPath: input.scriptPath,
    });
    const relPath = `__studio__/${studioId}`;
    const existing = this.records.get(studioId);

    const validateRelExists = (candidateRel: string | undefined): string | undefined => {
      if (!candidateRel) return undefined;
      if (!meta.wsRoot) return candidateRel;
      try {
        const abs = resolveSafeSpacePath(meta.wsRoot, candidateRel, meta.extraRoots ?? []);
        if (existsSync(abs) && statSync(abs).isFile()) {
          return candidateRel;
        }
      } catch {
        return undefined;
      }
      return undefined;
    };

    const previewRelPath =
      validateRelExists(sanitizeCleanPath(input.imagePath)) ?? existing?.previewRelPath;

    const firstDeliverableRel = input.files
      ?.map((f) => sanitizeCleanPath(f.path))
      .find((rel) => validateRelExists(rel) !== undefined);
    const scriptRel = sanitizeCleanPath(input.scriptPath);
    const revealRelPath =
      firstDeliverableRel ?? existing?.revealRelPath ?? validateRelExists(scriptRel);

    const cleanFiles = input.files
      ?.filter((f) => Boolean(f.path && f.path.trim()))
      .slice(0, 12)
      .map((f) => ({
        path: f.path.trim(),
        ...(f.title?.trim() ? { title: f.title.trim().slice(0, 80) } : {}),
      }));

    const prevIds = existing?.presentationIds ?? [];
    const nextIds = input.presentationId
      ? [...prevIds.filter((id) => id !== input.presentationId), input.presentationId].slice(
          -MAX_PRESENTATION_IDS_PER_STUDIO,
        )
      : prevIds;

    const cleanTitle = input.title.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Hi0 Studio';
    const cleanSubtitle = input.subtitle?.replace(/\s+/g, ' ').trim().slice(0, 160);
    const effectiveScriptPath = input.scriptPath ?? existing?.scriptPath;
    const slug = deriveStudioPortlessSlug({
      alias: input.slug,
      title: cleanTitle,
      scriptPath: effectiveScriptPath,
      port: input.port,
    });

    const record: DeclaredStudioRecord = {
      studioId,
      slug,
      relPath,
      path: `/workspace/${relPath}`,
      title: cleanTitle,
      ...(cleanSubtitle ? { subtitle: cleanSubtitle } : existing?.subtitle ? { subtitle: existing.subtitle } : {}),
      port: input.port,
      entryPath,
      healthPath,
      ...(input.scriptPath
        ? { scriptPath: input.scriptPath }
        : existing?.scriptPath
          ? { scriptPath: existing.scriptPath }
          : {}),
      ...(previewRelPath ? { previewRelPath } : {}),
      ...(revealRelPath ? { revealRelPath } : {}),
      ...(cleanFiles && cleanFiles.length > 0
        ? { files: cleanFiles }
        : existing?.files
          ? { files: existing.files }
          : {}),
      presentationIds: nextIds,
      createdAtMs: existing?.createdAtMs ?? now,
      updatedAtMs: now,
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
    };

    this.records.set(studioId, record);
    if (this.records.size > MAX_DECLARED_STUDIOS) {
      const sorted = Array.from(this.records.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      this.records.clear();
      for (const item of sorted.slice(0, MAX_DECLARED_STUDIOS)) {
        this.records.set(item.studioId, item);
      }
    }
    this.persist();
    return record;
  }

  findByPathOrId(rawPathOrId: string): DeclaredStudioRecord | null {
    this.ensureLoaded();
    const id = extractStudioIdFromPath(rawPathOrId);
    if (!id) return null;
    return this.records.get(id) ?? null;
  }

  findByPresentationId(presentationId: string): DeclaredStudioRecord | null {
    this.ensureLoaded();
    const clean = presentationId.trim();
    if (!clean) return null;
    for (const rec of this.records.values()) {
      if (rec.presentationIds.includes(clean)) {
        return rec;
      }
    }
    return null;
  }

  findBySlug(rawSlug: string): DeclaredStudioRecord | null {
    this.ensureLoaded();
    const target = rawSlug.trim().toLowerCase();
    if (!target || !PORTLESS_SLUG_RE.test(target) || /^\d+$/.test(target)) return null;
    let best: DeclaredStudioRecord | null = null;
    for (const rec of this.records.values()) {
      const recSlug =
        rec.slug ||
        deriveStudioPortlessSlug({
          title: rec.title,
          scriptPath: rec.scriptPath,
          port: rec.port,
        });
      const titleSlug = toAsciiSlug(rec.title);
      if (recSlug === target || (titleSlug && titleSlug !== 'studio' && titleSlug === target)) {
        if (!best || rec.updatedAtMs > best.updatedAtMs) {
          best = rec;
        }
      }
    }
    return best;
  }

  remove(rawPathOrId: string): boolean {
    this.ensureLoaded();
    const id = extractStudioIdFromPath(rawPathOrId);
    if (!id) return false;
    const deleted = this.records.delete(id);
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  clear(): void {
    this.ensureLoaded();
    if (this.records.size === 0) return;
    this.records.clear();
    this.persist();
  }

  list(
    wsRoot: string | undefined,
    extraRoots: readonly LinkedHostFolder[] = [],
    resolveUserById?: (userId: string) => OutputOwnerInfo | null,
    limit = 60,
  ): WorkspaceOutputItem[] {
    this.ensureLoaded();
    if (this.records.size === 0) return [];

    const checkFileExists = (relPath: string | undefined): boolean => {
      if (!relPath) return false;
      if (!wsRoot) return true;
      try {
        const abs = resolveSafeSpacePath(wsRoot, relPath, extraRoots);
        return existsSync(abs) && statSync(abs).isFile();
      } catch {
        return false;
      }
    };

    const items: WorkspaceOutputItem[] = [];
    for (const rec of this.records.values()) {
      if (rec.scriptPath) {
        const scriptRel = sanitizeCleanPath(rec.scriptPath);
        if (!scriptRel || !checkFileExists(scriptRel)) {
          continue;
        }
      }
      const previewPath = checkFileExists(rec.previewRelPath) ? rec.previewRelPath : undefined;
      const revealPath = checkFileExists(rec.revealRelPath) ? rec.revealRelPath : undefined;
      const freshOwner =
        rec.ownerUserId && resolveUserById ? resolveUserById(rec.ownerUserId) : null;

      const studioSpec: StudioOutputAppSpec = {
        studioId: rec.studioId,
        port: rec.port,
        entryPath: rec.entryPath,
        healthPath: rec.healthPath,
        ...(rec.scriptPath ? { scriptPath: rec.scriptPath } : {}),
      };

      items.push({
        path: rec.path,
        name: `${rec.studioId}.studio`,
        title: rec.title,
        ...(rec.subtitle ? { subtitle: rec.subtitle } : {}),
        kind: 'studio',
        studio: studioSpec,
        ...(previewPath ? { previewPath } : {}),
        ...(revealPath ? { revealPath } : {}),
        area: 'out',
        size: 0,
        createdAtMs: rec.createdAtMs,
        mtimeMs: rec.updatedAtMs,
        isDirectory: false,
        ownerUserId: freshOwner?.userId ?? rec.ownerUserId,
        ownerDisplayName: freshOwner?.displayName ?? rec.ownerDisplayName,
        ownerColor: freshOwner?.color ?? rec.ownerColor,
      });
    }

    items.sort((a, b) => (b.createdAtMs ?? b.mtimeMs) - (a.createdAtMs ?? a.mtimeMs));
    return items.slice(0, Math.max(1, limit));
  }
}
