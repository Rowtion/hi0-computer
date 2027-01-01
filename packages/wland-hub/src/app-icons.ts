import fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import type { GuestAppInfo } from './vm-driver.js';

export interface ResolvedAppIcon {
  data: Buffer;
  contentType: string;
  ext: string;
}

const VALID_ICON_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const NEGATIVE_CACHE_TTL_MS = 15 * 1000;
const DEFAULT_MAX_CONCURRENT_READS = 4;

const ICON_EXTS: ReadonlyArray<{ ext: string; contentType: string }> = [
  { ext: 'svg', contentType: 'image/svg+xml' },
  { ext: 'png', contentType: 'image/png' },
  { ext: 'webp', contentType: 'image/webp' },
  { ext: 'ico', contentType: 'image/x-icon' },
  { ext: 'jpg', contentType: 'image/jpeg' },
];

export function isValidAppIconId(id: string): boolean {
  return VALID_ICON_ID_RE.test(id) && !id.includes('..');
}

export class AppIconStore {
  private readonly iconsDir: string | null;
  private readonly maxConcurrentReads: number;
  private readonly memoryCache = new Map<string, ResolvedAppIcon>();
  private readonly negativeCache = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<ResolvedAppIcon | null>>();
  private readonly pendingInvalidations = new Map<string, Promise<void>>();
  private activeReads = 0;
  private readonly readWaiters: Array<() => void> = [];

  constructor(iconsDir: string | null, options?: { maxConcurrentReads?: number }) {
    this.iconsDir = iconsDir;
    const rawLimit = options?.maxConcurrentReads ?? DEFAULT_MAX_CONCURRENT_READS;
    this.maxConcurrentReads =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.floor(rawLimit)
        : DEFAULT_MAX_CONCURRENT_READS;
  }

  private async withReadSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeReads >= this.maxConcurrentReads) {
      await new Promise<void>((resolve) => {
        this.readWaiters.push(resolve);
      });
    }
    this.activeReads += 1;
    try {
      return await fn();
    } finally {
      this.activeReads -= 1;
      const next = this.readWaiters.shift();
      if (next) next();
    }
  }

  private async readDiskCache(id: string): Promise<ResolvedAppIcon | null> {
    if (!this.iconsDir) return null;
    for (const { ext, contentType } of ICON_EXTS) {
      const file = join(this.iconsDir, `${id}.${ext}`);
      try {
        const data = await fsPromises.readFile(file);
        if (data.length > 0) {
          return { data, contentType, ext };
        }
      } catch {
        // Ignore missing or broken cache entry
      }
    }
    return null;
  }

  private async writeDiskCache(id: string, icon: ResolvedAppIcon): Promise<void> {
    if (!this.iconsDir) return;
    try {
      await fsPromises.mkdir(this.iconsDir, { recursive: true });
      await Promise.all(
        ICON_EXTS.filter(({ ext }) => ext !== icon.ext).map(({ ext }) =>
          fsPromises.unlink(join(this.iconsDir!, `${id}.${ext}`)).catch(() => {
            // Ignore missing old extension file
          }),
        ),
      );
      await fsPromises.writeFile(join(this.iconsDir, `${id}.${icon.ext}`), icon.data);
    } catch {
      // Ignore cache write errors
    }
  }

  invalidate(id: string): Promise<void> {
    if (!isValidAppIconId(id)) return Promise.resolve();
    this.memoryCache.delete(id);
    this.negativeCache.delete(id);
    if (!this.iconsDir) return Promise.resolve();
    const iconsDir = this.iconsDir;
    const prev = this.pendingInvalidations.get(id);
    const task = (async () => {
      if (prev) {
        await prev.catch(() => {});
      }
      await Promise.all(
        ICON_EXTS.map(({ ext }) =>
          fsPromises.unlink(join(iconsDir, `${id}.${ext}`)).catch(() => {
            // Ignore missing file or unlink errors
          }),
        ),
      );
    })();
    this.pendingInvalidations.set(id, task);
    void task.finally(() => {
      if (this.pendingInvalidations.get(id) === task) {
        this.pendingInvalidations.delete(id);
      }
    });
    return task;
  }

  clear(): void {
    this.memoryCache.clear();
    this.negativeCache.clear();
  }

  async clearAll(): Promise<void> {
    this.clear();
    if (!this.iconsDir) return;
    try {
      const entries = await fsPromises.readdir(this.iconsDir);
      await Promise.all(
        entries.map((name) =>
          fsPromises.unlink(join(this.iconsDir!, name)).catch(() => {
            // Ignore unlink races
          }),
        ),
      );
    } catch {
      // Ignore missing cache dir
    }
  }

  async resolveIcon(
    app: GuestAppInfo,
    readContainerIcon?: (appId: string) => Promise<ResolvedAppIcon | null>,
  ): Promise<ResolvedAppIcon | null> {
    if (!isValidAppIconId(app.id)) return null;

    const memHit = this.memoryCache.get(app.id);
    if (memHit) return memHit;

    const existing = this.inFlight.get(app.id);
    if (existing) return existing;

    const task = (async (): Promise<ResolvedAppIcon | null> => {
      try {
        const pendingInvalidation = this.pendingInvalidations.get(app.id);
        if (pendingInvalidation) {
          await pendingInvalidation;
        }

        const cachedAfterWait = this.memoryCache.get(app.id);
        if (cachedAfterWait) return cachedAfterWait;

        const diskHit = await this.readDiskCache(app.id);
        if (diskHit) {
          this.memoryCache.set(app.id, diskHit);
          return diskHit;
        }

        const negAt = this.negativeCache.get(app.id);
        if (negAt !== undefined && Date.now() - negAt < NEGATIVE_CACHE_TTL_MS) {
          return null;
        }

        let resolved: ResolvedAppIcon | null = null;
        if (app.installed && app.kind !== 'cli' && readContainerIcon) {
          resolved = await this.withReadSlot(() => readContainerIcon(app.id));
        }
        if (resolved) {
          this.memoryCache.set(app.id, resolved);
          this.negativeCache.delete(app.id);
          await this.writeDiskCache(app.id, resolved);
          return resolved;
        }
        this.negativeCache.set(app.id, Date.now());
        return null;
      } finally {
        this.inFlight.delete(app.id);
      }
    })();

    this.inFlight.set(app.id, task);
    return task;
  }
}
