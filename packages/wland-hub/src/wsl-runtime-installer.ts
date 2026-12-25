import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { downloadVerifiedFile } from './download-manager.js';
import {
  WSL2_MODERN_MSI_GITHUB_URL,
  WSL2_MODERN_MSI_MIRROR_URL,
  WSL2_MODERN_MSI_SHA256,
  WSL2_MODERN_MSI_SIZE_BYTES,
} from './wsl-vm-driver.js';

export const WSL2_MODERN_MSI_VERSION = '2.7.14.0';
export const WSL2_MODERN_MSI_FILENAME = `wsl-${WSL2_MODERN_MSI_VERSION}-x64.msi`;

const ALLOWED_WSL_DOWNLOAD_HOSTS = new Set([
  'dl.hi0.app',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function isAllowedWslDownloadUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_WSL_DOWNLOAD_HOSTS.has(host)) return true;
  if (host === 'github.com' && /^\/microsoft\/wsl\/releases\/download\//i.test(parsed.pathname)) {
    return true;
  }
  return false;
}

export type WslInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'done'
  | 'needs_reboot'
  | 'error';

export interface WslInstallSnapshot {
  phase: WslInstallPhase;
  version: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  sourceUrl: string | null;
  msiPath: string | null;
  needsReboot: boolean;
  error: string | null;
  updatedAt: number;
}

export interface WslMsiInstallResult {
  ok: boolean;
  needsReboot: boolean;
  output: string;
}

export interface WslRuntimeInstallerOptions {
  cacheDir: string;
  version?: string;
  msiFilename?: string;
  mirrorUrl?: string;
  upstreamUrl?: string;
  expectedSha256?: string;
  expectedSizeBytes?: number;
  fetchFn?: typeof fetch;
  installMsiFn: (msiPath: string) => Promise<WslMsiInstallResult>;
  stallTimeoutMs?: number;
  minParallelBytes?: number;
  chunkSizeBytes?: number;
  parallelConcurrency?: number;
}

export class WslRuntimeInstaller {
  private readonly cacheDir: string;
  private readonly version: string;
  private readonly msiFilename: string;
  private readonly mirrorUrl: string;
  private readonly upstreamUrl: string;
  private readonly expectedSha256: string;
  private readonly expectedSizeBytes: number;
  private readonly fetchFn: typeof fetch;
  private readonly installMsiFn: (msiPath: string) => Promise<WslMsiInstallResult>;
  private readonly stallTimeoutMs: number;
  private readonly minParallelBytes: number;
  private readonly chunkSizeBytes: number;
  private readonly parallelConcurrency: number;
  private inFlight: Promise<WslInstallSnapshot> | null = null;
  private snapshot: WslInstallSnapshot;

  constructor(options: WslRuntimeInstallerOptions) {
    this.cacheDir = options.cacheDir;
    this.version = options.version ?? WSL2_MODERN_MSI_VERSION;
    this.msiFilename = options.msiFilename ?? WSL2_MODERN_MSI_FILENAME;
    this.mirrorUrl = options.mirrorUrl ?? WSL2_MODERN_MSI_MIRROR_URL;
    this.upstreamUrl = options.upstreamUrl ?? WSL2_MODERN_MSI_GITHUB_URL;
    this.expectedSha256 = (options.expectedSha256 ?? WSL2_MODERN_MSI_SHA256).toLowerCase();
    this.expectedSizeBytes = options.expectedSizeBytes ?? WSL2_MODERN_MSI_SIZE_BYTES;
    this.fetchFn = options.fetchFn ?? fetch;
    this.installMsiFn = options.installMsiFn;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
    this.minParallelBytes = options.minParallelBytes ?? 16 * 1024 * 1024;
    this.chunkSizeBytes = options.chunkSizeBytes ?? 8 * 1024 * 1024;
    this.parallelConcurrency = Math.max(1, options.parallelConcurrency ?? 6);
    this.snapshot = {
      phase: 'idle',
      version: this.version,
      downloadedBytes: 0,
      totalBytes: this.expectedSizeBytes,
      percent: 0,
      speedBps: 0,
      sourceUrl: null,
      msiPath: null,
      needsReboot: false,
      error: null,
      updatedAt: Date.now(),
    };
  }

  getSnapshot(): WslInstallSnapshot {
    return { ...this.snapshot };
  }

  private update(patch: Partial<WslInstallSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      updatedAt: Date.now(),
    };
  }

  startInstall(): WslInstallSnapshot {
    if (!this.inFlight) {
      this.update({
        phase: 'downloading',
        downloadedBytes: 0,
        totalBytes: this.expectedSizeBytes,
        percent: 0,
        speedBps: 0,
        needsReboot: false,
        error: null,
      });
      this.inFlight = this.runInstall().finally(() => {
        this.inFlight = null;
      });
    }
    return this.getSnapshot();
  }

  async installAndWait(): Promise<WslInstallSnapshot> {
    if (!this.inFlight) {
      this.startInstall();
    }
    return this.inFlight!;
  }

  private async runInstall(): Promise<WslInstallSnapshot> {
    const msiPath = join(this.cacheDir, this.msiFilename);

    try {
      await downloadVerifiedFile({
        urls: [this.mirrorUrl, this.upstreamUrl],
        destPath: msiPath,
        expectedSha256: this.expectedSha256,
        expectedSizeBytes: this.expectedSizeBytes,
        fetchFn: this.fetchFn,
        stallTimeoutMs: this.stallTimeoutMs,
        validateRedirectUrl: isAllowedWslDownloadUrl,
        maxRedirects: 5,
        parallel: {
          minParallelBytes: this.minParallelBytes,
          chunkSizeBytes: this.chunkSizeBytes,
          concurrency: this.parallelConcurrency,
        },
        label: 'WSL 2 installer',
        onSourceSelected: ({ url, totalBytes }) =>
          this.update({
            phase: 'downloading',
            sourceUrl: url,
            downloadedBytes: 0,
            totalBytes,
            percent: 0,
            speedBps: 0,
            error: null,
          }),
        onProgress: ({ downloadedBytes, totalBytes, percent, speedBps }) =>
          this.update({ phase: 'downloading', downloadedBytes, totalBytes, percent, speedBps }),
        onVerifying: ({ source, downloadedBytes, totalBytes }) =>
          this.update({
            phase: 'verifying',
            downloadedBytes,
            totalBytes,
            percent: 100,
            speedBps: 0,
            ...(source === 'cache' ? { msiPath } : {}),
          }),
      });

      return await this.runLocalMsiInstall(msiPath);
    } catch (err) {
      this.update({
        phase: 'error',
        speedBps: 0,
        error: (err as Error).message || 'Failed to install WSL 2 runtime',
      });
      return this.getSnapshot();
    }
  }

  private async runLocalMsiInstall(msiPath: string): Promise<WslInstallSnapshot> {
    this.update({
      phase: 'installing',
      msiPath,
      percent: 100,
      speedBps: 0,
      error: null,
    });
    const res = await this.installMsiFn(msiPath);
    if (res.ok) {
      rmSync(msiPath, { force: true });
      this.update({
        phase: res.needsReboot ? 'needs_reboot' : 'done',
        msiPath: null,
        needsReboot: Boolean(res.needsReboot),
        error: null,
      });
      return this.getSnapshot();
    }
    this.update({
      phase: 'error',
      msiPath,
      needsReboot: false,
      error: res.output || 'WSL 2 installation failed',
    });
    return this.getSnapshot();
  }
}
