import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GuestAppInfo } from './vm-driver.js';

export interface ResolvedAppIcon {
  data: Buffer;
  contentType: string;
  ext: string;
}

const VALID_ICON_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const NEGATIVE_CACHE_TTL_MS = 15 * 1000;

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
  private readonly memoryCache = new Map<string, ResolvedAppIcon>();
  private readonly negativeCache = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<ResolvedAppIcon | null>>();

  constructor(iconsDir: string | null) {
    this.iconsDir = iconsDir;
  }

  private readDiskCache(id: string): ResolvedAppIcon | null {
    if (!this.iconsDir || !existsSync(this.iconsDir)) return null;
    for (const { ext, contentType } of ICON_EXTS) {
      const file = join(this.iconsDir, `${id}.${ext}`);
      if (!existsSync(file)) continue;
      try {
        const data = readFileSync(file);
        if (data.length > 0) {
          return { data, contentType, ext };
        }
      } catch {
        // Ignore broken cache entry
      }
    }
    return null;
  }

  private writeDiskCache(id: string, icon: ResolvedAppIcon): void {
    if (!this.iconsDir) return;
    try {
      mkdirSync(this.iconsDir, { recursive: true });
      for (const { ext } of ICON_EXTS) {
        const old = join(this.iconsDir, `${id}.${ext}`);
        if (ext !== icon.ext && existsSync(old)) {
          try {
            unlinkSync(old);
          } catch {
            // Ignore
          }
        }
      }
      writeFileSync(join(this.iconsDir, `${id}.${icon.ext}`), icon.data);
    } catch {
      // Ignore cache write errors
    }
  }

  invalidate(id: string): void {
    if (!isValidAppIconId(id)) return;
    this.memoryCache.delete(id);
    this.negativeCache.delete(id);
    if (!this.iconsDir || !existsSync(this.iconsDir)) return;
    for (const { ext } of ICON_EXTS) {
      const file = join(this.iconsDir, `${id}.${ext}`);
      if (existsSync(file)) {
        try {
          unlinkSync(file);
        } catch {
          // Ignore
        }
      }
    }
  }

  clear(): void {
    this.memoryCache.clear();
    this.negativeCache.clear();
  }

  async resolveIcon(
    app: GuestAppInfo,
    readContainerIcon?: (appId: string) => Promise<ResolvedAppIcon | null>,
  ): Promise<ResolvedAppIcon | null> {
    if (!isValidAppIconId(app.id)) return null;

    const memHit = this.memoryCache.get(app.id);
    if (memHit) return memHit;

    const diskHit = this.readDiskCache(app.id);
    if (diskHit) {
      this.memoryCache.set(app.id, diskHit);
      return diskHit;
    }

    const negAt = this.negativeCache.get(app.id);
    if (negAt !== undefined && Date.now() - negAt < NEGATIVE_CACHE_TTL_MS) {
      return null;
    }

    const existing = this.inFlight.get(app.id);
    if (existing) return existing;

    const task = (async (): Promise<ResolvedAppIcon | null> => {
      try {
        let resolved: ResolvedAppIcon | null = null;
        if (app.installed && app.kind !== 'cli' && readContainerIcon) {
          resolved = await readContainerIcon(app.id);
        }
        if (resolved) {
          this.memoryCache.set(app.id, resolved);
          this.negativeCache.delete(app.id);
          this.writeDiskCache(app.id, resolved);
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
