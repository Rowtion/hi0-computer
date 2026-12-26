import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import type { ManagedToolScreenshot } from '@hi0/protocol';

const DEFAULT_MAX_SCREENSHOTS_PER_SESSION = 100;
const DEFAULT_MAX_BYTES_PER_SESSION = 50 * 1024 * 1024; // 50 MiB
const DEFAULT_MAX_SINGLE_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MiB

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,160}\.(png|jpe?g|webp|gif)$/i;

export interface StepScreenshotImageInput {
  mimeType?: string;
  mediaType?: string;
  data?: string;
}

export interface ManagedStepScreenshotFile {
  data: Buffer;
  mimeType: string;
  bytes: number;
}

export interface ManagedStepScreenshotStoreOptions {
  rootDir: string;
  maxScreenshotsPerSession?: number;
  maxBytesPerSession?: number;
  maxSingleScreenshotBytes?: number;
}

export function isValidScreenshotSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === 'string' &&
    SAFE_SESSION_ID_RE.test(sessionId) &&
    !sessionId.includes('..')
  );
}

export function isValidScreenshotFilename(filename: string): boolean {
  if (typeof filename !== 'string' || !filename) return false;
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) return false;
  if (basename(filename) !== filename) return false;
  return SAFE_FILENAME_RE.test(filename);
}

function normalizeImageMimeType(raw?: string): { mimeType: string; ext: string } {
  const low = (raw ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  switch (low) {
    case 'image/jpeg':
    case 'image/jpg':
      return { mimeType: 'image/jpeg', ext: 'jpg' };
    case 'image/webp':
      return { mimeType: 'image/webp', ext: 'webp' };
    case 'image/gif':
      return { mimeType: 'image/gif', ext: 'gif' };
    case 'image/png':
    default:
      return { mimeType: 'image/png', ext: 'png' };
  }
}

function mimeTypeFromFilename(filename: string): string {
  switch (extname(filename).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.png':
    default:
      return 'image/png';
  }
}

function sanitizeCallIdFragment(callId: string): string {
  const cleaned = callId.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 24);
  return cleaned || 'call';
}

function resolveSessionScreenshotDir(rootDir: string, sessionId: string): string | null {
  if (!rootDir || !isValidScreenshotSessionId(sessionId)) return null;
  const resolvedRoot = resolve(rootDir);
  const candidate = resolve(resolvedRoot, sessionId);
  if (candidate !== join(resolvedRoot, sessionId) || !candidate.startsWith(resolvedRoot + sep)) {
    return null;
  }
  return candidate;
}

function resolveScreenshotFilePath(
  rootDir: string,
  sessionId: string,
  filename: string,
): string | null {
  if (!isValidScreenshotFilename(filename)) return null;
  const sessionDir = resolveSessionScreenshotDir(rootDir, sessionId);
  if (!sessionDir) return null;
  const candidate = resolve(sessionDir, filename);
  if (!candidate.startsWith(sessionDir + sep)) {
    return null;
  }
  return candidate;
}

async function measureSessionDirectoryUsageAsync(
  sessionDir: string,
): Promise<{ count: number; bytes: number }> {
  let entries: string[];
  try {
    entries = await fsPromises.readdir(sessionDir);
  } catch {
    return { count: 0, bytes: 0 };
  }
  let count = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (!isValidScreenshotFilename(entry)) continue;
    try {
      const st = await fsPromises.stat(join(sessionDir, entry));
      if (st.isFile()) {
        count += 1;
        bytes += st.size;
      }
    } catch {
      // Ignore racing deletions
    }
  }
  return { count, bytes };
}

export function deleteSessionScreenshotsDir(rootDir: string | null | undefined, sessionId: string): void {
  if (!rootDir) return;
  const sessionDir = resolveSessionScreenshotDir(rootDir, sessionId);
  if (!sessionDir) return;
  try {
    rmSync(sessionDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

export async function deleteSessionScreenshotsDirAsync(
  rootDir: string | null | undefined,
  sessionId: string,
): Promise<void> {
  if (!rootDir) return;
  const sessionDir = resolveSessionScreenshotDir(rootDir, sessionId);
  if (!sessionDir) return;
  try {
    await fsPromises.rm(sessionDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Disk-backed, session-scoped step screenshot store with per-session file count
 * and byte caps plus strict path-traversal guards.
 */
export class ManagedStepScreenshotStore {
  readonly rootDir: string;
  private readonly maxScreenshotsPerSession: number;
  private readonly maxBytesPerSession: number;
  private readonly maxSingleScreenshotBytes: number;
  private readonly usageCache = new Map<string, { count: number; bytes: number }>();
  private readonly usageHydrationInFlight = new Map<
    string,
    Promise<{ count: number; bytes: number }>
  >();
  private readonly createdSessionDirs = new Set<string>();
  private readonly sessionGeneration = new Map<string, number>();

  constructor(options: ManagedStepScreenshotStoreOptions) {
    this.rootDir = resolve(options.rootDir);
    this.maxScreenshotsPerSession = Math.max(
      1,
      options.maxScreenshotsPerSession ?? DEFAULT_MAX_SCREENSHOTS_PER_SESSION,
    );
    this.maxBytesPerSession = Math.max(
      1024,
      options.maxBytesPerSession ?? DEFAULT_MAX_BYTES_PER_SESSION,
    );
    this.maxSingleScreenshotBytes = Math.max(
      1024,
      options.maxSingleScreenshotBytes ?? DEFAULT_MAX_SINGLE_SCREENSHOT_BYTES,
    );
  }

  private async getOrHydrateSessionUsage(
    sessionId: string,
    sessionDir: string,
  ): Promise<{ count: number; bytes: number }> {
    const cached = this.usageCache.get(sessionId);
    if (cached) {
      return cached;
    }

    const inflight = this.usageHydrationInFlight.get(sessionId);
    if (inflight) {
      return await inflight;
    }

    const generation = this.sessionGeneration.get(sessionId) ?? 0;
    const hydrationPromise = measureSessionDirectoryUsageAsync(sessionDir).then((measured) => {
      if ((this.sessionGeneration.get(sessionId) ?? 0) === generation) {
        const existing = this.usageCache.get(sessionId);
        if (existing) {
          return existing;
        }
        this.usageCache.set(sessionId, measured);
        return measured;
      }
      return measured;
    });
    this.usageHydrationInFlight.set(sessionId, hydrationPromise);
    try {
      return await hydrationPromise;
    } finally {
      if (this.usageHydrationInFlight.get(sessionId) === hydrationPromise) {
        this.usageHydrationInFlight.delete(sessionId);
      }
    }
  }

  async saveStepScreenshots(
    sessionId: string,
    callId: string,
    images: readonly StepScreenshotImageInput[],
    capturedAt = Date.now(),
  ): Promise<ManagedToolScreenshot[]> {
    if (!images || images.length === 0) return [];
    const sessionDir = resolveSessionScreenshotDir(this.rootDir, sessionId);
    if (!sessionDir) return [];

    const usage = await this.getOrHydrateSessionUsage(sessionId, sessionDir);
    if (
      usage.count >= this.maxScreenshotsPerSession ||
      usage.bytes >= this.maxBytesPerSession
    ) {
      return [];
    }

    const saved: ManagedToolScreenshot[] = [];
    const callFrag = sanitizeCallIdFragment(callId);

    for (let idx = 0; idx < images.length; idx += 1) {
      if (usage.count >= this.maxScreenshotsPerSession) break;
      const img = images[idx];
      if (!img || typeof img.data !== 'string' || !img.data.trim()) continue;

      const rawBase64 = img.data.includes(',')
        ? img.data.slice(img.data.indexOf(',') + 1).trim()
        : img.data.trim();
      if (!rawBase64) continue;

      let buf: Buffer;
      try {
        buf = Buffer.from(rawBase64, 'base64');
      } catch {
        continue;
      }
      if (buf.length === 0 || buf.length > this.maxSingleScreenshotBytes) continue;
      if (usage.bytes + buf.length > this.maxBytesPerSession) continue;

      const { mimeType, ext } = normalizeImageMimeType(img.mimeType || img.mediaType);
      const id = `shot_${capturedAt.toString(36)}_${randomBytes(4).toString('hex')}`;
      const filename = `step_${capturedAt.toString(36)}_${callFrag}_${idx}_${randomBytes(3).toString('hex')}.${ext}`;
      const targetPath = resolveScreenshotFilePath(this.rootDir, sessionId, filename);
      if (!targetPath) continue;

      usage.count += 1;
      usage.bytes += buf.length;
      try {
        if (!this.createdSessionDirs.has(sessionId)) {
          await fsPromises.mkdir(sessionDir, { recursive: true, mode: 0o700 });
          try {
            await fsPromises.chmod(sessionDir, 0o700);
          } catch {
            // Ignore chmod errors on platforms/filesystems that don't support POSIX modes
          }
          this.createdSessionDirs.add(sessionId);
        }
        await fsPromises.writeFile(targetPath, buf, { mode: 0o600 });
        saved.push({
          id,
          filename,
          mimeType,
          bytes: buf.length,
          capturedAt,
        });
      } catch (err) {
        usage.count = Math.max(0, usage.count - 1);
        usage.bytes = Math.max(0, usage.bytes - buf.length);
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          this.createdSessionDirs.delete(sessionId);
        }
        // Ignore transient write failures so tool execution is never disrupted
      }
    }

    return saved;
  }

  async readStepScreenshot(
    sessionId: string,
    filename: string,
  ): Promise<ManagedStepScreenshotFile | null> {
    const filePath = resolveScreenshotFilePath(this.rootDir, sessionId, filename);
    if (!filePath) return null;
    try {
      const st = await fsPromises.stat(filePath);
      if (!st.isFile() || st.size <= 0 || st.size > this.maxSingleScreenshotBytes) {
        return null;
      }
      const data = await fsPromises.readFile(filePath);
      return {
        data,
        mimeType: mimeTypeFromFilename(filename),
        bytes: data.length,
      };
    } catch {
      return null;
    }
  }

  async deleteSessionScreenshots(sessionId: string): Promise<void> {
    this.sessionGeneration.set(sessionId, (this.sessionGeneration.get(sessionId) ?? 0) + 1);
    this.usageCache.delete(sessionId);
    this.usageHydrationInFlight.delete(sessionId);
    this.createdSessionDirs.delete(sessionId);
    await deleteSessionScreenshotsDirAsync(this.rootDir, sessionId);
  }
}
