import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { computeFileSha256, downloadSingleStream } from './download-manager.js';

const execFileAsync = promisify(execFile);

export const APPLE_CONTAINER_VERSION = '1.7.1';
export const APPLE_CONTAINER_PKG_FILENAME = `container-${APPLE_CONTAINER_VERSION}-installer-signed.pkg`;
export const APPLE_CONTAINER_PKG_MIRROR_URL = `https://dl.hi0.app/deps/apple-container/${APPLE_CONTAINER_PKG_FILENAME}`;
export const APPLE_CONTAINER_PKG_UPSTREAM_URL = `https://github.com/apple/container/releases/download/${APPLE_CONTAINER_VERSION}/${APPLE_CONTAINER_PKG_FILENAME}`;
export const APPLE_CONTAINER_PKG_SHA256 =
  'b6739caf3d47ca53a78f1a7edf32521420a75c7941838c3cefa75f30b80f5a97';
export const APPLE_CONTAINER_PKG_SIZE_BYTES = 169_630_704;

export const APPLE_CONTAINER_KERNEL_ARCHIVE_FILENAME = 'vmlinux-6.18.56-208-debug.tar.gz';
export const APPLE_CONTAINER_KERNEL_MIRROR_URL = `https://dl.hi0.app/deps/apple-container/${APPLE_CONTAINER_KERNEL_ARCHIVE_FILENAME}`;
export const APPLE_CONTAINER_KERNEL_ARCHIVE_SHA256 =
  '50a837a894142f20d3aff6625cc0cead66aded2f6673e510724058f8e7f7bc5d';
export const APPLE_CONTAINER_KERNEL_BINARY_NAME = 'vmlinux-6.18.56-208-debug';
export const APPLE_CONTAINER_KERNEL_BINARY_SHA256 =
  '98a1005f8cc395e99b85775b9dce2b239190520b102bf549f4225104dcd7f511';

export type AppleContainerInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'opened'
  | 'error';

export interface AppleContainerInstallSnapshot {
  phase: AppleContainerInstallPhase;
  version: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  sourceUrl: string | null;
  pkgPath: string | null;
  error: string | null;
  updatedAt: number;
}

export interface AppleContainerInstallerOptions {
  cacheDir: string;
  version?: string;
  pkgFilename?: string;
  mirrorUrl?: string;
  upstreamUrl?: string;
  expectedSha256?: string;
  expectedSizeBytes?: number;
  fetchFn?: typeof fetch;
  openPkgFn?: (pkgPath: string) => Promise<void>;
  stallTimeoutMs?: number;
}

export interface AppleContainerKernelMirrorOptions {
  homeDir?: string;
  mirrorUrl?: string;
  expectedArchiveSha256?: string;
  binaryName?: string;
  expectedBinarySha256?: string;
  fetchFn?: typeof fetch;
  extractTarGzFn?: (archivePath: string, targetDir: string) => Promise<void>;
  runContainer: (args: string[], timeoutMs?: number) => Promise<string>;
}

async function defaultOpenPkg(pkgPath: string): Promise<void> {
  await execFileAsync('open', [pkgPath], { timeout: 15_000 });
}

async function defaultExtractTarGz(archivePath: string, targetDir: string): Promise<void> {
  await execFileAsync('tar', ['-xzf', archivePath, '-C', targetDir], { timeout: 30_000 });
}

export class AppleContainerInstaller {
  private readonly cacheDir: string;
  private readonly version: string;
  private readonly pkgFilename: string;
  private readonly mirrorUrl: string;
  private readonly upstreamUrl: string;
  private readonly expectedSha256: string;
  private readonly expectedSizeBytes: number;
  private readonly fetchFn: typeof fetch;
  private readonly openPkgFn: (pkgPath: string) => Promise<void>;
  private readonly stallTimeoutMs: number;
  private inFlight: Promise<AppleContainerInstallSnapshot> | null = null;
  private snapshot: AppleContainerInstallSnapshot;

  constructor(options: AppleContainerInstallerOptions) {
    this.cacheDir = options.cacheDir;
    this.version = options.version ?? APPLE_CONTAINER_VERSION;
    this.pkgFilename = options.pkgFilename ?? APPLE_CONTAINER_PKG_FILENAME;
    this.mirrorUrl = options.mirrorUrl ?? APPLE_CONTAINER_PKG_MIRROR_URL;
    this.upstreamUrl = options.upstreamUrl ?? APPLE_CONTAINER_PKG_UPSTREAM_URL;
    this.expectedSha256 = (options.expectedSha256 ?? APPLE_CONTAINER_PKG_SHA256).toLowerCase();
    this.expectedSizeBytes = options.expectedSizeBytes ?? APPLE_CONTAINER_PKG_SIZE_BYTES;
    this.fetchFn = options.fetchFn ?? fetch;
    this.openPkgFn = options.openPkgFn ?? defaultOpenPkg;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
    this.snapshot = {
      phase: 'idle',
      version: this.version,
      downloadedBytes: 0,
      totalBytes: this.expectedSizeBytes,
      percent: 0,
      speedBps: 0,
      sourceUrl: null,
      pkgPath: null,
      error: null,
      updatedAt: Date.now(),
    };
  }

  getSnapshot(): AppleContainerInstallSnapshot {
    return { ...this.snapshot };
  }

  private update(patch: Partial<AppleContainerInstallSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      updatedAt: Date.now(),
    };
  }

  startInstall(): AppleContainerInstallSnapshot {
    if (!this.inFlight) {
      this.update({
        phase: 'downloading',
        downloadedBytes: 0,
        totalBytes: this.expectedSizeBytes,
        percent: 0,
        speedBps: 0,
        error: null,
      });
      this.inFlight = this.runInstall().finally(() => {
        this.inFlight = null;
      });
    }
    return this.getSnapshot();
  }

  async installAndOpen(): Promise<AppleContainerInstallSnapshot> {
    if (!this.inFlight) {
      this.startInstall();
    }
    return this.inFlight!;
  }

  private async runInstall(): Promise<AppleContainerInstallSnapshot> {
    mkdirSync(this.cacheDir, { recursive: true });
    const pkgPath = join(this.cacheDir, this.pkgFilename);
    const partPath = `${pkgPath}.part`;

    try {
      // Reuse cached .pkg only if exact SHA-256 matches Apple's official signed installer
      if (existsSync(pkgPath)) {
        const size = statSync(pkgPath).size;
        this.update({
          phase: 'verifying',
          downloadedBytes: size,
          totalBytes: size || this.expectedSizeBytes,
          percent: 100,
          speedBps: 0,
          pkgPath,
        });
        const actual = await computeFileSha256(pkgPath);
        if (actual === this.expectedSha256) {
          await this.openPkgFn(pkgPath);
          this.update({ phase: 'opened', pkgPath, percent: 100, error: null });
          return this.getSnapshot();
        }
        rmSync(pkgPath, { force: true });
      }

      const candidates = Array.from(new Set([this.mirrorUrl, this.upstreamUrl].filter(Boolean)));
      let lastError: Error | null = null;

      for (const url of candidates) {
        rmSync(partPath, { force: true });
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

          const finalSize = statSync(partPath).size;
          this.update({
            phase: 'verifying',
            downloadedBytes: finalSize,
            totalBytes: finalSize || this.expectedSizeBytes,
            percent: 100,
            speedBps: 0,
          });

          const actualSha = await computeFileSha256(partPath);
          if (actualSha !== this.expectedSha256) {
            rmSync(partPath, { force: true });
            throw new Error(
              `Apple Container installer checksum mismatch (expected ${this.expectedSha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
            );
          }

          renameSync(partPath, pkgPath);
          await this.openPkgFn(pkgPath);
          this.update({
            phase: 'opened',
            pkgPath,
            percent: 100,
            speedBps: 0,
            error: null,
          });
          return this.getSnapshot();
        } catch (err) {
          rmSync(partPath, { force: true });
          lastError = err instanceof Error ? err : new Error(String(err));
        }
      }

      throw lastError ?? new Error('Failed to download Apple Container installer');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.update({
        phase: 'error',
        speedBps: 0,
        error: message,
      });
      return this.getSnapshot();
    }
  }
}

export async function ensureAppleContainerKernelFromMirror(
  options: AppleContainerKernelMirrorOptions,
): Promise<{ installed: boolean; skipped: boolean }> {
  const homeDir = options.homeDir ?? homedir();
  const defaultKernelLink = join(
    homeDir,
    'Library',
    'Application Support',
    'com.apple.container',
    'kernels',
    'default.kernel-arm64',
  );
  if (existsSync(defaultKernelLink)) {
    return { installed: false, skipped: true };
  }

  const mirrorUrl = options.mirrorUrl ?? APPLE_CONTAINER_KERNEL_MIRROR_URL;
  const expectedArchiveSha256 = (
    options.expectedArchiveSha256 ?? APPLE_CONTAINER_KERNEL_ARCHIVE_SHA256
  ).toLowerCase();
  const binaryName = options.binaryName ?? APPLE_CONTAINER_KERNEL_BINARY_NAME;
  const expectedBinarySha256 = (
    options.expectedBinarySha256 ?? APPLE_CONTAINER_KERNEL_BINARY_SHA256
  ).toLowerCase();
  const fetchFn = options.fetchFn ?? fetch;
  const extractTarGzFn = options.extractTarGzFn ?? defaultExtractTarGz;

  const workDir = mkdtempSync(join(tmpdir(), 'hi0-apple-kernel-'));
  try {
    const archivePath = join(workDir, APPLE_CONTAINER_KERNEL_ARCHIVE_FILENAME);
    await downloadSingleStream({
      url: mirrorUrl,
      destPath: archivePath,
      fetchFn,
      stallTimeoutMs: 30_000,
    });

    const archiveSha = await computeFileSha256(archivePath);
    if (archiveSha !== expectedArchiveSha256) {
      throw new Error(
        `Kernel archive checksum mismatch (expected ${expectedArchiveSha256.slice(0, 12)}, got ${archiveSha.slice(0, 12)})`,
      );
    }

    await extractTarGzFn(archivePath, workDir);
    const extractedBinaryPath = join(workDir, binaryName);
    if (!existsSync(extractedBinaryPath)) {
      throw new Error(`Extracted kernel binary missing: ${binaryName}`);
    }

    const binarySha = await computeFileSha256(extractedBinaryPath);
    if (binarySha !== expectedBinarySha256) {
      throw new Error(
        `Kernel binary checksum mismatch (expected ${expectedBinarySha256.slice(0, 12)}, got ${binarySha.slice(0, 12)})`,
      );
    }

    await options.runContainer(
      ['system', 'kernel', 'set', '--binary', extractedBinaryPath, '--arch', 'arm64', '--force'],
      30_000,
    );
    return { installed: true, skipped: false };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
