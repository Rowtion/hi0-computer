import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertSafeSharedAncestors,
  assertSafeSharedAncestorsAsync,
  ensureSubdirNoSymlink,
  safeOpenRegularFileNoFollow,
  safeOpenRegularFileNoFollowAsync,
  safeReadFileNoFollow,
  safeReadFileNoFollowAsync,
} from '../space-config.js';
import {
  assertFileNotSymlinkOrDirSync,
  atomicWriteNoFollowSync,
  resolveSafeArtifactDirAsync,
  resolveSafeArtifactDirSync,
  writeNewFileNoFollowSync,
} from './artifact-fs-guards.js';

const ALLOWED_ASSET_MIME_TYPES: Readonly<Record<string, number>> = {
  'image/png': 20 * 1024 * 1024,
  'image/jpeg': 20 * 1024 * 1024,
  'image/webp': 20 * 1024 * 1024,
  'image/gif': 20 * 1024 * 1024,
  'image/svg+xml': 2 * 1024 * 1024,
  'application/pdf': 20 * 1024 * 1024,
  'video/mp4': 20 * 1024 * 1024,
  'video/webm': 20 * 1024 * 1024,
  'audio/mpeg': 20 * 1024 * 1024,
  'audio/wav': 20 * 1024 * 1024,
  'audio/ogg': 20 * 1024 * 1024,
  'audio/webm': 20 * 1024 * 1024,
  'text/plain': 16 * 1024 * 1024,
  'text/csv': 16 * 1024 * 1024,
  'text/markdown': 16 * 1024 * 1024,
  'application/json': 16 * 1024 * 1024,
  'font/woff2': 10 * 1024 * 1024,
  'application/octet-stream': 20 * 1024 * 1024,
};

const MAX_ASSETS_PER_ARTIFACT = 500;
const MAX_TOTAL_ASSET_BYTES = 512 * 1024 * 1024;
const VALID_ASSET_ID_RE = /^[a-f0-9]{40}$/;

export interface ArtifactAssetMeta {
  id: string;
  contentType: string;
  sizeBytes: number;
  uploadedAt: number;
  url: string;
}

interface PersistedAssetsIndex {
  assets: ArtifactAssetMeta[];
}

export class ArtifactAssetError extends Error {
  readonly code:
    | 'invalid_request'
    | 'unsupported_type'
    | 'too_large'
    | 'quota_or_state'
    | 'not_found';

  constructor(code: ArtifactAssetError['code'], message: string) {
    super(message);
    this.name = 'ArtifactAssetError';
    this.code = code;
  }
}

export function isValidAssetId(id: string): boolean {
  return VALID_ASSET_ID_RE.test(id);
}

/**
 * Sanitizes an uploaded SVG document: strips `<script>`, `<style>`, `<foreignObject>`,
 * `<animate*>` / `<set>`, inline `on*` event attributes, dangerous `javascript:`/`vbscript:`/`data:`
 * URLs, and external `<use>` hrefs (only fragment `#id` allowed).
 */
export function sanitizeUploadedSvg(rawSvg: string): string {
  const trimmed = rawSvg.trim();
  if (!/<svg\b/i.test(trimmed)) {
    throw new ArtifactAssetError('invalid_request', 'SVG asset must contain an <svg> root element.');
  }
  return trimmed
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/<(?:iframe|object|embed|applet|animate|animateTransform|animateMotion|set)\b[\s\S]*?(?:<\/(?:iframe|object|embed|applet|animate|animateTransform|animateMotion|set)\s*>|\/?>)/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\s+(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (full, dq: string | undefined, sq: string | undefined) => {
        const val = (dq ?? sq ?? '').trim();
        if (val.startsWith('#')) return full;
        return '';
      },
    )
    .replace(/(?:javascript|vbscript|data)\s*:/gi, '');
}

function startsWithHtmlMarkup(buf: Buffer): boolean {
  const head = buf.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  return (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<script') ||
    head.startsWith('<body') ||
    head.startsWith('<head')
  );
}

function assertNotSymlinkOrDirSync(filePath: string, label: string): void {
  try {
    assertFileNotSymlinkOrDirSync(filePath, label);
  } catch {
    throw new ArtifactAssetError('quota_or_state', `Refusing symlink or directory for ${label}.`);
  }
}

export class ArtifactAssetManager {
  private readonly getArtifactDir: (id: string) => string | null;
  private readonly getArtifactDirAsync?: (id: string) => Promise<string | null>;
  private readonly listArtifactIds: () => string[];
  private readonly blobOwnerCache = new Map<string, string>();

  constructor(options: {
    getArtifactDir: (id: string) => string | null;
    getArtifactDirAsync?: (id: string) => Promise<string | null>;
    listArtifactIds: () => string[];
  }) {
    this.getArtifactDir = options.getArtifactDir;
    this.getArtifactDirAsync = options.getArtifactDirAsync;
    this.listArtifactIds = options.listArtifactIds;
  }

  private resolveSafeDirSync(artifactId: string): string | null {
    return resolveSafeArtifactDirSync(this.getArtifactDir(artifactId));
  }

  private async resolveSafeDirAsync(artifactId: string): Promise<string | null> {
    const raw = this.getArtifactDirAsync
      ? await this.getArtifactDirAsync(artifactId)
      : this.getArtifactDir(artifactId);
    return resolveSafeArtifactDirAsync(raw);
  }

  private readIndex(artifactId: string): ArtifactAssetMeta[] {
    const dir = this.resolveSafeDirSync(artifactId);
    if (!dir) return [];
    const idxPath = join(dir, 'blobs.json');
    try {
      const { data } = safeReadFileNoFollow(idxPath);
      const parsed = JSON.parse(data.toString('utf8')) as Partial<PersistedAssetsIndex>;
      return Array.isArray(parsed.assets) ? parsed.assets : [];
    } catch {
      return [];
    }
  }

  private async readIndexAsync(artifactId: string): Promise<ArtifactAssetMeta[]> {
    const dir = await this.resolveSafeDirAsync(artifactId);
    if (!dir) return [];
    const idxPath = join(dir, 'blobs.json');
    try {
      const { data } = await safeReadFileNoFollowAsync(idxPath);
      const parsed = JSON.parse(data.toString('utf8')) as Partial<PersistedAssetsIndex>;
      return Array.isArray(parsed.assets) ? parsed.assets : [];
    } catch {
      return [];
    }
  }

  private writeIndex(artifactId: string, assets: ArtifactAssetMeta[]): void {
    const dir = this.resolveSafeDirSync(artifactId);
    if (!dir) {
      throw new ArtifactAssetError('quota_or_state', 'Artifact directory unavailable.');
    }
    const idxPath = join(dir, 'blobs.json');
    const payload = Buffer.from(`${JSON.stringify({ assets }, null, 2)}\n`, 'utf8');
    try {
      atomicWriteNoFollowSync(dir, idxPath, payload, 'blobs.json', 0o600);
    } catch {
      throw new ArtifactAssetError('quota_or_state', 'Refusing to write blobs.json through symlink or directory.');
    }
  }

  list(artifactId: string): {
    assets: ArtifactAssetMeta[];
    usage: { files: number; bytes: number; maxFiles: number; maxBytes: number };
  } {
    const assets = this.readIndex(artifactId);
    const bytes = assets.reduce((sum, a) => sum + a.sizeBytes, 0);
    return {
      assets,
      usage: {
        files: assets.length,
        bytes,
        maxFiles: MAX_ASSETS_PER_ARTIFACT,
        maxBytes: MAX_TOTAL_ASSET_BYTES,
      },
    };
  }

  async listAsync(artifactId: string): Promise<{
    assets: ArtifactAssetMeta[];
    usage: { files: number; bytes: number; maxFiles: number; maxBytes: number };
  }> {
    const assets = await this.readIndexAsync(artifactId);
    const bytes = assets.reduce((sum, a) => sum + a.sizeBytes, 0);
    return {
      assets,
      usage: {
        files: assets.length,
        bytes,
        maxFiles: MAX_ASSETS_PER_ARTIFACT,
        maxBytes: MAX_TOTAL_ASSET_BYTES,
      },
    };
  }

  upload(artifactId: string, rawBytes: Buffer, rawContentType: string): ArtifactAssetMeta {
    const dir = this.resolveSafeDirSync(artifactId);
    if (!dir) {
      throw new ArtifactAssetError('quota_or_state', `Artifact "${artifactId}" not found.`);
    }
    assertNotSymlinkOrDirSync(join(dir, 'blobs.json'), 'blobs.json');
    const contentType = rawContentType.split(';', 1)[0]!.trim().toLowerCase();
    const maxForType = ALLOWED_ASSET_MIME_TYPES[contentType];
    if (!maxForType) {
      throw new ArtifactAssetError(
        'unsupported_type',
        `Unsupported asset content type: "${contentType}".`,
      );
    }

    let finalBytes = rawBytes;
    if (contentType === 'image/svg+xml') {
      finalBytes = Buffer.from(sanitizeUploadedSvg(rawBytes.toString('utf8')), 'utf8');
    } else if (
      contentType.startsWith('image/') ||
      contentType.startsWith('video/') ||
      contentType.startsWith('audio/') ||
      contentType === 'application/pdf'
    ) {
      if (startsWithHtmlMarkup(rawBytes)) {
        throw new ArtifactAssetError(
          'invalid_request',
          'Binary asset payload must not begin with HTML markup.',
        );
      }
    }

    if (finalBytes.byteLength === 0) {
      throw new ArtifactAssetError('invalid_request', 'Uploaded asset must not be empty.');
    }
    if (finalBytes.byteLength > maxForType) {
      throw new ArtifactAssetError(
        'too_large',
        `Asset (${finalBytes.byteLength} B) exceeds limit for ${contentType}.`,
      );
    }

    const current = this.readIndex(artifactId);
    const totalBytes = current.reduce((s, a) => s + a.sizeBytes, 0);
    if (current.length >= MAX_ASSETS_PER_ARTIFACT) {
      throw new ArtifactAssetError('quota_or_state', 'Artifact asset count limit reached.');
    }
    if (totalBytes + finalBytes.byteLength > MAX_TOTAL_ASSET_BYTES) {
      throw new ArtifactAssetError('quota_or_state', 'Artifact asset storage budget exceeded.');
    }

    const assetId = randomBytes(20).toString('hex');
    let blobsDir: string;
    try {
      blobsDir = ensureSubdirNoSymlink(dir, ['blobs']);
      assertSafeSharedAncestors(dir, blobsDir, false);
    } catch {
      throw new ArtifactAssetError('quota_or_state', 'Refusing symlink or unsafe blobs directory.');
    }
    const blobPath = join(blobsDir, assetId);
    assertNotSymlinkOrDirSync(blobPath, `blobs/${assetId}`);
    writeNewFileNoFollowSync(blobPath, finalBytes);

    const meta: ArtifactAssetMeta = {
      id: assetId,
      contentType,
      sizeBytes: finalBytes.byteLength,
      uploadedAt: Date.now(),
      url: `/_blob/${assetId}`,
    };
    this.writeIndex(artifactId, [...current, meta]);
    this.blobOwnerCache.set(assetId, artifactId);
    return meta;
  }

  delete(artifactId: string, rawIdOrUrl: string): { deleted: boolean } {
    const assetId = rawIdOrUrl.trim().replace(/^\/_blob\//, '');
    if (!isValidAssetId(assetId)) return { deleted: false };
    const dir = this.resolveSafeDirSync(artifactId);
    if (!dir) return { deleted: false };
    assertNotSymlinkOrDirSync(join(dir, 'blobs.json'), 'blobs.json');
    const current = this.readIndex(artifactId);
    const next = current.filter((a) => a.id !== assetId);
    if (next.length === current.length) return { deleted: false };
    const blobsDir = join(dir, 'blobs');
    let blobsExists = false;
    try {
      assertSafeSharedAncestors(dir, blobsDir, false);
      blobsExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new ArtifactAssetError('quota_or_state', 'Refusing symlink or unsafe blobs directory.');
      }
    }
    if (blobsExists) {
      const blobPath = join(blobsDir, assetId);
      assertNotSymlinkOrDirSync(blobPath, `blobs/${assetId}`);
      rmSync(blobPath, { force: true });
    }
    this.writeIndex(artifactId, next);
    this.blobOwnerCache.delete(assetId);
    return { deleted: true };
  }

  clearArtifact(artifactId: string): void {
    const dir = this.resolveSafeDirSync(artifactId);
    if (!dir) return;
    const idxPath = join(dir, 'blobs.json');
    const blobsDir = join(dir, 'blobs');
    assertNotSymlinkOrDirSync(idxPath, 'blobs.json');
    try {
      const lst = lstatSync(blobsDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new ArtifactAssetError('quota_or_state', 'Refusing symlink or non-directory for blobs.');
      }
    } catch (err) {
      if (err instanceof ArtifactAssetError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new ArtifactAssetError('quota_or_state', 'Failed to verify blobs directory.');
      }
    }
    const current = this.readIndex(artifactId);
    for (const a of current) {
      this.blobOwnerCache.delete(a.id);
    }
    rmSync(blobsDir, { recursive: true, force: true });
    rmSync(idxPath, { force: true });
  }

  resolveBlob(
    assetId: string,
    restrictToArtifactId?: string,
  ): { artifactId: string; meta: ArtifactAssetMeta; absPath: string } | null {
    if (!isValidAssetId(assetId)) return null;
    const tryArtifact = (artId: string) => {
      const dir = this.resolveSafeDirSync(artId);
      if (!dir) return null;
      const meta = this.readIndex(artId).find((a) => a.id === assetId);
      if (!meta) return null;
      const blobsDir = join(dir, 'blobs');
      const absPath = join(blobsDir, assetId);
      try {
        assertSafeSharedAncestors(dir, blobsDir, false);
        const { fd } = safeOpenRegularFileNoFollow(absPath);
        closeSync(fd);
      } catch {
        return null;
      }
      this.blobOwnerCache.set(assetId, artId);
      return { artifactId: artId, meta, absPath };
    };

    if (restrictToArtifactId) {
      return tryArtifact(restrictToArtifactId);
    }

    const cached = this.blobOwnerCache.get(assetId);
    if (cached) {
      const hit = tryArtifact(cached);
      if (hit) return hit;
      this.blobOwnerCache.delete(assetId);
    }

    for (const artId of this.listArtifactIds()) {
      const hit = tryArtifact(artId);
      if (hit) return hit;
    }
    return null;
  }

  async resolveBlobAsync(
    assetId: string,
    restrictToArtifactId?: string,
  ): Promise<{ artifactId: string; meta: ArtifactAssetMeta; absPath: string } | null> {
    if (!isValidAssetId(assetId)) return null;
    const tryArtifact = async (artId: string) => {
      const dir = await this.resolveSafeDirAsync(artId);
      if (!dir) return null;
      const index = await this.readIndexAsync(artId);
      const meta = index.find((a) => a.id === assetId);
      if (!meta) return null;
      const blobsDir = join(dir, 'blobs');
      const absPath = join(blobsDir, assetId);
      try {
        await assertSafeSharedAncestorsAsync(dir, blobsDir, false);
        const { handle } = await safeOpenRegularFileNoFollowAsync(absPath);
        await handle.close();
      } catch {
        return null;
      }
      this.blobOwnerCache.set(assetId, artId);
      return { artifactId: artId, meta, absPath };
    };

    if (restrictToArtifactId) {
      return tryArtifact(restrictToArtifactId);
    }

    const cached = this.blobOwnerCache.get(assetId);
    if (cached) {
      const hit = await tryArtifact(cached);
      if (hit) return hit;
      this.blobOwnerCache.delete(assetId);
    }

    for (const artId of this.listArtifactIds()) {
      const hit = await tryArtifact(artId);
      if (hit) return hit;
    }
    return null;
  }
}
