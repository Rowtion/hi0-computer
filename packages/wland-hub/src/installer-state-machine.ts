import { join } from 'node:path';
import { downloadVerifiedFile } from './download-manager.js';

interface BaseInstallerSnapshot {
  phase: string;
  version: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  sourceUrl: string | null;
  error: string | null;
  updatedAt: number;
}

interface VerifiedInstallerRunnerConfig<TSnapshot extends BaseInstallerSnapshot> {
  cacheDir: string;
  filename: string;
  version: string;
  mirrorUrl: string;
  upstreamUrl: string;
  expectedSha256: string;
  expectedSizeBytes: number;
  fetchFn?: typeof fetch;
  stallTimeoutMs?: number;
  minParallelBytes?: number;
  chunkSizeBytes?: number;
  parallelConcurrency?: number;
  validateRedirectUrl: (nextUrl: string) => boolean;
  label: string;
  defaultErrorMessage?: string;
  initialExtra: Omit<TSnapshot, keyof BaseInstallerSnapshot>;
  startExtra?: Partial<TSnapshot>;
  onCacheVerifying?: (artifactPath: string) => Partial<TSnapshot>;
  onDownloaded: (
    artifactPath: string,
    update: (patch: Partial<TSnapshot>) => void,
  ) => Promise<void>;
}

/**
 * Shared state machine and verified-download runner for platform installers
 * (`AppleContainerInstaller`, `WslRuntimeInstaller`).
 */
export class VerifiedInstallerRunner<TSnapshot extends BaseInstallerSnapshot> {
  private readonly destPath: string;
  private readonly mirrorUrl: string;
  private readonly upstreamUrl: string;
  private readonly expectedSha256: string;
  private readonly expectedSizeBytes: number;
  private readonly fetchFn: typeof fetch;
  private readonly stallTimeoutMs: number;
  private readonly minParallelBytes: number;
  private readonly chunkSizeBytes: number;
  private readonly parallelConcurrency: number;
  private readonly validateRedirectUrl: (nextUrl: string) => boolean;
  private readonly label: string;
  private readonly defaultErrorMessage?: string;
  private readonly startExtra?: Partial<TSnapshot>;
  private readonly onCacheVerifying?: (artifactPath: string) => Partial<TSnapshot>;
  private readonly onDownloaded: VerifiedInstallerRunnerConfig<TSnapshot>['onDownloaded'];
  private inFlight: Promise<TSnapshot> | null = null;
  private snapshot: TSnapshot;

  constructor(config: VerifiedInstallerRunnerConfig<TSnapshot>) {
    this.destPath = join(config.cacheDir, config.filename);
    this.mirrorUrl = config.mirrorUrl;
    this.upstreamUrl = config.upstreamUrl;
    this.expectedSha256 = config.expectedSha256.toLowerCase();
    this.expectedSizeBytes = config.expectedSizeBytes;
    this.fetchFn = config.fetchFn ?? fetch;
    this.stallTimeoutMs = config.stallTimeoutMs ?? 30_000;
    this.minParallelBytes = config.minParallelBytes ?? 16 * 1024 * 1024;
    this.chunkSizeBytes = config.chunkSizeBytes ?? 8 * 1024 * 1024;
    this.parallelConcurrency = Math.max(1, config.parallelConcurrency ?? 6);
    this.validateRedirectUrl = config.validateRedirectUrl;
    this.label = config.label;
    this.defaultErrorMessage = config.defaultErrorMessage;
    this.startExtra = config.startExtra;
    this.onCacheVerifying = config.onCacheVerifying;
    this.onDownloaded = config.onDownloaded;
    this.snapshot = {
      phase: 'idle',
      version: config.version,
      downloadedBytes: 0,
      totalBytes: this.expectedSizeBytes,
      percent: 0,
      speedBps: 0,
      sourceUrl: null,
      error: null,
      updatedAt: Date.now(),
      ...config.initialExtra,
    } as TSnapshot;
  }

  getSnapshot(): TSnapshot {
    return { ...this.snapshot };
  }

  private update = (patch: Partial<TSnapshot>): void => {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      updatedAt: Date.now(),
    };
  };

  startInstall(): TSnapshot {
    if (!this.inFlight) {
      this.update({
        phase: 'downloading',
        downloadedBytes: 0,
        totalBytes: this.expectedSizeBytes,
        percent: 0,
        speedBps: 0,
        error: null,
        ...this.startExtra,
      } as Partial<TSnapshot>);
      this.inFlight = this.runInstall().finally(() => {
        this.inFlight = null;
      });
    }
    return this.getSnapshot();
  }

  async installAndWait(): Promise<TSnapshot> {
    if (!this.inFlight) {
      this.startInstall();
    }
    return this.inFlight!;
  }

  private async runInstall(): Promise<TSnapshot> {
    const destPath = this.destPath;
    try {
      await downloadVerifiedFile({
        urls: [this.mirrorUrl, this.upstreamUrl],
        destPath,
        expectedSha256: this.expectedSha256,
        expectedSizeBytes: this.expectedSizeBytes,
        fetchFn: this.fetchFn,
        stallTimeoutMs: this.stallTimeoutMs,
        validateRedirectUrl: this.validateRedirectUrl,
        maxRedirects: 5,
        parallel: {
          minParallelBytes: this.minParallelBytes,
          chunkSizeBytes: this.chunkSizeBytes,
          concurrency: this.parallelConcurrency,
        },
        label: this.label,
        onSourceSelected: ({ url, totalBytes }) =>
          this.update({
            phase: 'downloading',
            sourceUrl: url,
            downloadedBytes: 0,
            totalBytes,
            percent: 0,
            speedBps: 0,
            error: null,
          } as Partial<TSnapshot>),
        onProgress: ({ downloadedBytes, totalBytes, percent, speedBps }) =>
          this.update({
            phase: 'downloading',
            downloadedBytes,
            totalBytes,
            percent,
            speedBps,
          } as Partial<TSnapshot>),
        onVerifying: ({ source, downloadedBytes, totalBytes }) =>
          this.update({
            phase: 'verifying',
            downloadedBytes,
            totalBytes,
            percent: 100,
            speedBps: 0,
            ...(source === 'cache' && this.onCacheVerifying ? this.onCacheVerifying(destPath) : {}),
          } as Partial<TSnapshot>),
      });

      await this.onDownloaded(destPath, this.update);
      return this.getSnapshot();
    } catch (err) {
      const message =
        (err instanceof Error ? err.message : String(err)) ||
        this.defaultErrorMessage ||
        `Failed to install ${this.label}`;
      this.update({
        phase: 'error',
        speedBps: 0,
        error: message,
      } as Partial<TSnapshot>);
      return this.getSnapshot();
    }
  }
}
