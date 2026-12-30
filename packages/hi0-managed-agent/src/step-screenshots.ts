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

interface PendingScreenshotWrite {
  readonly promise: Promise<ManagedStepScreenshotFile | null>;
}

interface PlannedScreenshotItem {
  readonly id: string;
  readonly filename: string;
  readonly targetPath: string;
  readonly mimeType: string;
  readonly rawBase64: string;
  readonly estimatedBytes: number;
  readonly capturedAt: number;
  readonly resolvePending: (file: ManagedStepScreenshotFile | null) => void;
  settled: boolean;
}

function estimateBase64DecodedBytes(rawBase64: string): number {
  const compact = /\s/.test(rawBase64) ? rawBase64.replace(/\s+/g, '') : rawBase64;
  const len = compact.length;
  if (len === 0) return 0;
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

async function measureSessionDirectoryUsage(sessionDir: string): Promise<SessionUsage> {
  let entries: string[];
  try {
    entries = await fsPromises.readdir(sessionDir);
  } catch {
    return { count: 0, bytes: 0 };
  }
  const validEntries = entries.filter((entry) => isValidScreenshotFilename(entry));
  if (validEntries.length === 0) {
    return { count: 0, bytes: 0 };
  }
  const sizes = await Promise.all(
    validEntries.map(async (entry) => {
      try {
        const st = await fsPromises.stat(join(sessionDir, entry));
        return st.isFile() ? st.size : null;
      } catch {
        // Ignore racing deletions
        return null;
      }
    }),
  );
  let count = 0;
  let bytes = 0;
  for (const size of sizes) {
    if (size !== null) {
      count += 1;
      bytes += size;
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
  private readonly pendingUsage = new Map<string, SessionUsage>();
  private readonly ensuredSessionDirs = new Set<string>();
  private readonly pendingWrites = new Map<string, Map<string, PendingScreenshotWrite>>();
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

  private settlePendingItem(
    sessionId: string,
    item: PlannedScreenshotItem,
    file: ManagedStepScreenshotFile | null,
  ): void {
    if (item.settled) return;
    item.settled = true;

    const sessionPending = this.pendingWrites.get(sessionId);
    if (sessionPending) {
      sessionPending.delete(item.filename);
      if (sessionPending.size === 0) {
        this.pendingWrites.delete(sessionId);
      }
    }

    const pending = this.pendingUsage.get(sessionId);
    if (pending) {
      pending.count = Math.max(0, pending.count - 1);
      pending.bytes = Math.max(0, pending.bytes - item.estimatedBytes);
      if (pending.count === 0) {
        this.pendingUsage.delete(sessionId);
      }
    }

    item.resolvePending(file);
  }

  private enqueueStepScreenshots(
    sessionId: string,
    callId: string,
    images: readonly StepScreenshotImageInput[],
    capturedAt: number,
  ): { scheduled: ManagedToolScreenshot[]; completion: Promise<ManagedToolScreenshot[]> } {
    if (!images || images.length === 0) {
      return { scheduled: [], completion: Promise.resolve([]) };
    }
    const sessionDir = resolveSessionScreenshotDir(this.rootDir, sessionId);
    if (!sessionDir) {
      return { scheduled: [], completion: Promise.resolve([]) };
    }

    const confirmed = this.sessionUsage.get(sessionId);
    let pending = this.pendingUsage.get(sessionId);
    let effectiveCount = (confirmed?.count ?? 0) + (pending?.count ?? 0);
    let effectiveBytes = (confirmed?.bytes ?? 0) + (pending?.bytes ?? 0);
    if (
      effectiveCount >= this.maxScreenshotsPerSession ||
      effectiveBytes >= this.maxBytesPerSession
    ) {
      return { scheduled: [], completion: Promise.resolve([]) };
    }

    const callFrag = sanitizeCallIdFragment(callId);
    const scheduled: ManagedToolScreenshot[] = [];
    const planned: PlannedScreenshotItem[] = [];
    let sessionPendingMap = this.pendingWrites.get(sessionId);

    for (let idx = 0; idx < images.length; idx += 1) {
      if (effectiveCount >= this.maxScreenshotsPerSession) break;
      const img = images[idx];
      if (!img || typeof img.data !== 'string' || !img.data.trim()) continue;

      const rawBase64 = img.data.includes(',')
        ? img.data.slice(img.data.indexOf(',') + 1).trim()
        : img.data.trim();
      if (!rawBase64) continue;

      const estimatedBytes = estimateBase64DecodedBytes(rawBase64);
      if (estimatedBytes <= 0 || estimatedBytes > this.maxSingleScreenshotBytes) continue;
      if (effectiveBytes + estimatedBytes > this.maxBytesPerSession) continue;

      const { mimeType, ext } = normalizeImageMimeType(img.mimeType || img.mediaType);
      const id = `shot_${capturedAt.toString(36)}_${randomBytes(4).toString('hex')}`;
      const filename = `step_${capturedAt.toString(36)}_${callFrag}_${idx}_${randomBytes(3).toString('hex')}.${ext}`;
      const targetPath = resolveScreenshotFilePath(this.rootDir, sessionId, filename);
      if (!targetPath) continue;

      let resolvePending!: (file: ManagedStepScreenshotFile | null) => void;
      const promise = new Promise<ManagedStepScreenshotFile | null>((res) => {
        resolvePending = res;
      });

      if (!sessionPendingMap) {
        sessionPendingMap = new Map<string, PendingScreenshotWrite>();
        this.pendingWrites.set(sessionId, sessionPendingMap);
      }
      sessionPendingMap.set(filename, { promise });

      if (!pending) {
        pending = { count: 0, bytes: 0 };
        this.pendingUsage.set(sessionId, pending);
      }
      pending.count += 1;
      pending.bytes += estimatedBytes;
      effectiveCount += 1;
      effectiveBytes += estimatedBytes;

      planned.push({
        id,
        filename,
        targetPath,
        mimeType,
        rawBase64,
        estimatedBytes,
        capturedAt,
        resolvePending,
        settled: false,
      });
      scheduled.push({
        id,
        filename,
        mimeType,
        bytes: estimatedBytes,
        capturedAt,
      });
    }

    if (planned.length === 0) {
      return { scheduled: [], completion: Promise.resolve([]) };
    }

    const completion = this.enqueueSessionOp(sessionId, async () => {
      try {
        const usage = await this.getOrInitSessionUsage(sessionId, sessionDir);
        const toWrite: Array<{ item: PlannedScreenshotItem; buf: Buffer }> = [];

        for (const item of planned) {
          if (usage.count >= this.maxScreenshotsPerSession) {
            this.settlePendingItem(sessionId, item, null);
            continue;
          }

          let buf: Buffer;
          try {
            buf = Buffer.from(item.rawBase64, 'base64');
          } catch {
            this.settlePendingItem(sessionId, item, null);
            continue;
          }
          if (
            buf.length === 0 ||
            buf.length > this.maxSingleScreenshotBytes ||
            usage.bytes + buf.length > this.maxBytesPerSession
          ) {
            this.settlePendingItem(sessionId, item, null);
            continue;
          }

          usage.count += 1;
          usage.bytes += buf.length;
          toWrite.push({ item, buf });
        }

        if (toWrite.length === 0) {
          return [];
        }

        if (!this.ensuredSessionDirs.has(sessionId)) {
          try {
            await fsPromises.mkdir(sessionDir, { recursive: true, mode: 0o700 });
            try {
              await fsPromises.chmod(sessionDir, 0o700);
            } catch {
              // Ignore chmod errors on platforms/filesystems that don't support POSIX modes
            }
            this.ensuredSessionDirs.add(sessionId);
          } catch {
            for (const { item, buf } of toWrite) {
              usage.count = Math.max(0, usage.count - 1);
              usage.bytes = Math.max(0, usage.bytes - buf.length);
              this.settlePendingItem(sessionId, item, null);
            }
            return [];
          }
        }

        const results = await Promise.allSettled(
          toWrite.map(async ({ item, buf }) => {
            await fsPromises.writeFile(item.targetPath, buf, { mode: 0o600 });
            try {
              await fsPromises.chmod(item.targetPath, 0o600);
            } catch {
              // Ignore chmod errors on platforms/filesystems that don't support POSIX modes
            }
            return { item, buf };
          }),
        );

        const saved: ManagedToolScreenshot[] = [];
        for (let i = 0; i < results.length; i += 1) {
          const result = results[i]!;
          const { item, buf } = toWrite[i]!;
          if (result.status === 'fulfilled') {
            this.settlePendingItem(sessionId, item, {
              data: buf,
              mimeType: item.mimeType,
              bytes: buf.length,
            });
            saved.push({
              id: item.id,
              filename: item.filename,
              mimeType: item.mimeType,
              bytes: buf.length,
              capturedAt: item.capturedAt,
            });
          } else {
            // Roll back quota reservation on failed write so tool execution is never disrupted
            usage.count = Math.max(0, usage.count - 1);
            usage.bytes = Math.max(0, usage.bytes - buf.length);
            const errCode = (result.reason as NodeJS.ErrnoException | undefined)?.code;
            if (errCode === 'ENOENT') {
              this.ensuredSessionDirs.delete(sessionId);
            }
            this.settlePendingItem(sessionId, item, null);
          }
        }

        return saved;
      } catch {
        return [];
      } finally {
        for (const item of planned) {
          this.settlePendingItem(sessionId, item, null);
        }
      }
    });

    return { scheduled, completion };
  }

  scheduleStepScreenshots(
    sessionId: string,
    callId: string,
    images: readonly StepScreenshotImageInput[],
    capturedAt = Date.now(),
  ): ManagedToolScreenshot[] {
    const { scheduled, completion } = this.enqueueStepScreenshots(
      sessionId,
      callId,
      images,
      capturedAt,
    );
    void completion.catch(() => undefined);
    return scheduled;
  }

  async saveStepScreenshots(
    sessionId: string,
    callId: string,
    images: readonly StepScreenshotImageInput[],
    capturedAt = Date.now(),
  ): Promise<ManagedToolScreenshot[]> {
    const { completion } = this.enqueueStepScreenshots(sessionId, callId, images, capturedAt);
    return completion;
  }

  async flush(sessionId?: string): Promise<void> {
    if (sessionId !== undefined) {
      const pending = this.sessionQueues.get(sessionId);
      if (pending) {
        await pending;
      }
      return;
    }
    if (this.sessionQueues.size === 0) return;
    await Promise.allSettled(Array.from(this.sessionQueues.values()));
  }

  async readStepScreenshot(
    sessionId: string,
    filename: string,
  ): Promise<ManagedStepScreenshotFile | null> {
    const filePath = resolveScreenshotFilePath(this.rootDir, sessionId, filename);
    if (!filePath) return null;

    const pending = this.pendingWrites.get(sessionId)?.get(filename);
    if (pending) {
      return pending.promise;
    }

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
        this.ensuredSessionDirs.delete(sessionId);
      }
    });
  }
}
