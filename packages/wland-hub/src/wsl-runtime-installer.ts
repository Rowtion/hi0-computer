import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeFileSha256,
  downloadParallelRanges,
  downloadSingleStream,
} from './download-manager.js';
import {
  WSL2_MODERN_MSI_GITHUB_URL,
  WSL2_MODERN_MSI_MIRROR_URL,
  WSL2_MODERN_MSI_SHA256,
  WSL2_MODERN_MSI_SIZE_BYTES,
} from './wsl-vm-driver.js';

export const WSL2_MODERN_MSI_VERSION = '2.7.14.0';
export const WSL2_MODERN_MSI_FILENAME = `wsl-${WSL2_MODERN_MSI_VERSION}-x64.msi`;

export type WslInstallPhase =
  'idle' | 'downloading' | 'verifying' | 'installing' | 'done' | 'needs_reboot' | 'error';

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
    mkdirSync(this.cacheDir, { recursive: true });
    const msiPath = join(this.cacheDir, this.msiFilename);
    const partPath = `${msiPath}.part`;

    try {
      if (existsSync(msiPath)) {
        const size = statSync(msiPath).size;
        this.update({
          phase: 'verifying',
          downloadedBytes: size,
          totalBytes: size || this.expectedSizeBytes,
          percent: 100,
          speedBps: 0,
          msiPath,
        });
        const actual = await computeFileSha256(msiPath);
        if (actual === this.expectedSha256) {
          return await this.runLocalMsiInstall(msiPath);
        }
        rmSync(msiPath, { force: true });
      }

      const candidates = Array.from(new Set([this.mirrorUrl, this.upstreamUrl].filter(Boolean)));
      let lastError: Error | null = null;
      let verifiedReady = false;

      for (const url of candidates) {
        this.update({
          phase: 'downloading',
          sourceUrl: url,
          downloadedBytes: 0,
          totalBytes: this.expectedSizeBytes,
          percent: 0,
          speedBps: 0,
          error: null,
        });

        try {
          const usedParallel = await downloadParallelRanges({
            url,
            destPath: partPath,
            fetchFn: this.fetchFn,
            stallTimeoutMs: this.stallTimeoutMs,
            expectedSizeBytes: this.expectedSizeBytes,
            minParallelBytes: this.minParallelBytes,
            chunkSizeBytes: this.chunkSizeBytes,
            concurrency: this.parallelConcurrency,
            onProgress: ({ downloadedBytes, totalBytes, speedBps }) => {
              const effectiveTotal = totalBytes > 0 ? totalBytes : this.expectedSizeBytes;
              const percent =
                effectiveTotal > 0
                  ? Math.min(99, Math.floor((downloadedBytes / effectiveTotal) * 100))
                  : 0;
              this.update({
                phase: 'downloading',
                downloadedBytes,
                totalBytes: effectiveTotal,
                percent,
                speedBps,
              });
            },
          });
          if (!usedParallel) {
            rmSync(partPath, { force: true });
            rmSync(`${partPath}.chunks.json`, { force: true });
            await downloadSingleStream({
              url,
              destPath: partPath,
              fetchFn: this.fetchFn,
              stallTimeoutMs: this.stallTimeoutMs,
              expectedSizeBytes: this.expectedSizeBytes,
              onProgress: ({ downloadedBytes: dl, totalBytes: total, speedBps }) => {
                const effectiveTotal = total > 0 ? total : this.expectedSizeBytes;
                const percent =
                  effectiveTotal > 0 ? Math.min(99, Math.floor((dl / effectiveTotal) * 100)) : 0;
                this.update({
                  phase: 'downloading',
                  downloadedBytes: dl,
                  totalBytes: effectiveTotal,
                  percent,
                  speedBps,
                });
              },
            });
          }

          const finalSize = statSync(partPath).size;
          this.update({
            phase: 'verifying',
            downloadedBytes: finalSize,
            totalBytes: finalSize,
            percent: 100,
            speedBps: 0,
          });
          const actual = await computeFileSha256(partPath);
          if (actual !== this.expectedSha256) {
            throw new Error(
              `SHA-256 mismatch (${actual.slice(0, 12)} != ${this.expectedSha256.slice(0, 12)})`,
            );
          }

          rmSync(msiPath, { force: true });
          renameSync(partPath, msiPath);
          rmSync(`${partPath}.chunks.json`, { force: true });
          verifiedReady = true;
          break;
        } catch (err) {
          lastError = err as Error;
          rmSync(partPath, { force: true });
          rmSync(`${partPath}.chunks.json`, { force: true });
        }
      }

      if (!verifiedReady) {
        throw lastError ?? new Error('Failed to download WSL 2 installer');
      }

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
      needsReboot: Boolean(res.needsReboot),
      error: res.output || 'WSL 2 installation failed',
    });
    return this.getSnapshot();
  }
}
