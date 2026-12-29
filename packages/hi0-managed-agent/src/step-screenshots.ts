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

interface SessionUsage {
  count: number;
  bytes: number;
}

async function measureSessionDirectoryUsage(sessionDir: string): Promise<SessionUsage> {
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

/**
 * Disk-backed, session-scoped step screenshot store with per-session file count
 * and byte caps plus strict path-traversal guards.
 */
export class ManagedStepScreenshotStore {
  readonly rootDir: string;
  private readonly maxScreenshotsPerSession: number;
  private readonly maxBytesPerSession: number;
  private readonly maxSingleScreenshotBytes: number;
  private readonly sessionUsage = new Map<string, SessionUsage>();
  private readonly sessionQueues = new Map<string, Promise<void>>();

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

  private enqueueSessionOp<T>(sessionId: string, op: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const resultPromise = prev.then(op, op);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.sessionQueues.set(sessionId, tail);
    void tail.finally(() => {
      if (this.sessionQueues.get(sessionId) === tail) {
        this.sessionQueues.delete(sessionId);
      }
    });
    return resultPromise;
  }

  private async getOrInitSessionUsage(
    sessionId: string,
    sessionDir: string,
  ): Promise<SessionUsage> {
    let usage = this.sessionUsage.get(sessionId);
    if (!usage) {
      usage = await measureSessionDirectoryUsage(sessionDir);
      this.sessionUsage.set(sessionId, usage);
    }
    return usage;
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

    return this.enqueueSessionOp(sessionId, async () => {
      const usage = await this.getOrInitSessionUsage(sessionId, sessionDir);
      if (
        usage.count >= this.maxScreenshotsPerSession ||
        usage.bytes >= this.maxBytesPerSession
      ) {
        return [];
      }

      const saved: ManagedToolScreenshot[] = [];
      const callFrag = sanitizeCallIdFragment(callId);
      let ensuredDir = false;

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

        try {
          if (!ensuredDir) {
            await fsPromises.mkdir(sessionDir, { recursive: true, mode: 0o700 });
            try {
              await fsPromises.chmod(sessionDir, 0o700);
            } catch {
              // Ignore chmod errors on platforms/filesystems that don't support POSIX modes
            }
            ensuredDir = true;
          }
          await fsPromises.writeFile(targetPath, buf, { mode: 0o600 });
          try {
            await fsPromises.chmod(targetPath, 0o600);
          } catch {
            // Ignore chmod errors on platforms/filesystems that don't support POSIX modes
          }
          usage.count += 1;
          usage.bytes += buf.length;
          saved.push({
            id,
            filename,
            mimeType,
            bytes: buf.length,
            capturedAt,
          });
        } catch {
          // Ignore transient write failures so tool execution is never disrupted
        }
      }

      return saved;
    });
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
    const sessionDir = resolveSessionScreenshotDir(this.rootDir, sessionId);
    if (!sessionDir) return;
    await this.enqueueSessionOp(sessionId, async () => {
      try {
        await fsPromises.rm(sessionDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      } finally {
        this.sessionUsage.delete(sessionId);
      }
    });
  }
}
